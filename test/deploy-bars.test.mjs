/**
 * The deploy gate's own tests.
 *
 * `pnpm proof:deploy` is the one command a release manager runs, so its failure modes matter more
 * than its happy path: a bar whose script was renamed, a new proof nobody classified, a table that
 * silently lost a row. Those are all pure functions here, tested against the real `package.json` and
 * the real `docs/`, so a bar cannot be dropped by editing the script alone.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { cpSync, symlinkSync, existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BARS,
  GATE_KEY,
  UsageError,
  barProblems,
  dirtyTracked,
  extraArgs,
  formatTable,
  head,
  parseArgs,
  runOne,
  selectBars,
  summarize,
  uncoveredProofs,
} from '../scripts/deploy-bars.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const realDocs = new Set(BARS.map((bar) => bar.doc).filter((doc) => existsSync(join(ROOT, doc))));

test('the bar table follows the release guide: four bars, one claim each, unique ids', () => {
  assert.deepEqual(BARS.map((bar) => bar.bar), [1, 2, 3, 4]);
  assert.equal(new Set(BARS.map((bar) => bar.id)).size, BARS.length);
  for (const bar of BARS) {
    assert.ok(bar.claim.trim().length > 0, `bar ${bar.bar} has a claim`);
    assert.ok(bar.scriptKey.startsWith('proof:'), `bar ${bar.bar} names a proof script`);
  }
});

test('the checked-in repo satisfies the table: every script, ruling and document is real', () => {
  assert.deepEqual(barProblems(BARS, { scripts: pkg.scripts, docs: realDocs }), []);
  assert.deepEqual(uncoveredProofs(pkg.scripts, BARS), []);
  for (const bar of BARS) {
    assert.ok(existsSync(join(ROOT, bar.script)), `${bar.script} exists`);
  }
});

test('a renamed or repointed script is a shape problem, not a pass', () => {
  const scripts = { ...pkg.scripts };
  delete scripts['proof:honest'];
  const problems = barProblems(BARS, { scripts, docs: realDocs });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /bar 3 \(honest-checks\): package\.json has no `proof:honest` script/);

  const repointed = { ...pkg.scripts, 'proof:honest': 'node scripts/somewhere-else.mjs' };
  assert.match(
    barProblems(BARS, { scripts: repointed, docs: realDocs }).join('\n'),
    /bar 3 \(honest-checks\): `proof:honest` runs `node scripts\/somewhere-else\.mjs`, expected `node scripts\/honesty-proof\.mjs`/,
  );
});

test('a bar whose document is missing, whose id repeats, or which has no claim is caught', () => {
  const docs = new Set([...realDocs].filter((doc) => doc !== 'docs/honesty.md'));
  assert.match(barProblems(BARS, { scripts: pkg.scripts, docs }).join('\n'), /bar 3 \(honest-checks\): docs\/honesty\.md does not exist/);

  const duplicated = [...BARS, { ...BARS[0], bar: 5 }];
  assert.match(barProblems(duplicated, { scripts: pkg.scripts, docs: realDocs }).join('\n'), /bar 5 \(clean-install\): duplicate id/);

  const claimless = [{ ...BARS[0], claim: '  ' }, ...BARS.slice(1)];
  assert.match(barProblems(claimless, { scripts: pkg.scripts, docs: realDocs }).join('\n'), /bar 1 \(clean-install\): no claim/);
});

test('a fifth proof must be classified: bar, support proof, or the gate fails', () => {
  const withExtra = { ...pkg.scripts, 'proof:coverage': 'node scripts/coverage-proof.mjs' };
  assert.deepEqual(uncoveredProofs(withExtra, BARS), ['proof:coverage']);

  // The gate itself is not a bar, and a declared support proof is allowed without a table row.
  assert.deepEqual(uncoveredProofs({ ...pkg.scripts, [GATE_KEY]: pkg.scripts[GATE_KEY] }, BARS), []);
  assert.deepEqual(uncoveredProofs(withExtra, BARS, { support: { 'proof:coverage': 'feeds bar 2' } }), []);
});

test('--only picks one bar by number or id and refuses an unknown one', () => {
  assert.deepEqual(selectBars(BARS, '3').map((bar) => bar.id), ['honest-checks']);
  assert.deepEqual(selectBars(BARS, 4).map((bar) => bar.id), ['quickstart']);
  assert.deepEqual(selectBars(BARS, null).map((bar) => bar.bar), [1, 2, 3, 4]);
  assert.throws(() => selectBars(BARS, '9'), UsageError);
});

test('parseArgs tolerates the literal `--` pnpm forwards and rejects junk', () => {
  assert.deepEqual(parseArgs(['--', '--offline', '--only', '2']), {
    list: false,
    only: '2',
    json: false,
    offline: true,
    verbose: false,
    allowDirty: false,
    noBuild: false,
  });
  assert.equal(parseArgs(['--no-build', '--only', '3']).noBuild, true);
  assert.equal(parseArgs([]).noBuild, false, 'the build runs by default');
  assert.throws(() => parseArgs(['--nonsense']), UsageError);
});

test('--offline is forwarded only to the clean-install proof', () => {
  const offline = { offline: true };
  assert.deepEqual(extraArgs(BARS[0], offline), ['--', '--offline']);
  assert.deepEqual(extraArgs(BARS[3], offline), []);
  assert.deepEqual(extraArgs(BARS[0], { offline: false }), []);
});

test('the table and the summary say what failed, not just that something did', () => {
  const rows = [
    { bar: 1, id: 'clean-install', ok: true, ms: 12000 },
    { bar: 2, id: 'registry-install', ok: false, ms: 3000 },
    { bar: 3, id: 'honest-checks', ok: null, ms: null },
  ];
  const table = formatTable(rows);
  assert.match(table, /^bar\s+state\s+id/m);
  assert.match(table, /^1\s+ok\s+clean-install\s+12\.0s/m);
  assert.match(table, /^2\s+FAILED\s+registry-install\s+3\.0s/m);
  assert.match(table, /^3\s+skipped\s+honest-checks\s+-$/m);
  assert.deepEqual(summarize(rows), { passed: 1, failed: 1, total: 3 });
});

test('a failing child exits failed and its output is captured, not swallowed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deploy-bars-'));
  try {
    const script = join(dir, 'fails.mjs');
    writeFileSync(script, 'console.log("boom: the proof said no"); process.exit(3);\n');
    const result = await runOne(script, []);
    assert.equal(result.ok, false);
    assert.equal(result.code, 3);
    assert.match(result.output, /boom: the proof said no/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the gate names the commit it proves, and says so honestly outside a checkout', () => {
  assert.ok(head() === null || /^[0-9a-f]{7,}$/.test(head()), 'HEAD is a short sha or absent');
  assert.equal(typeof dirtyTracked(), 'boolean');

  // A real checkout: the commit is named, a clean tree is clean, a modified tracked file is dirty.
  const repo = mkdtempSync(join(tmpdir(), 'deploy-bars-git-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8' });
  try {
    git('init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    git('add', 'a.txt');
    git('commit', '-qm', 'one');
    assert.match(head(repo), /^[0-9a-f]{7,}$/);
    assert.equal(dirtyTracked(repo), false);
    writeFileSync(join(repo, 'a.txt'), 'two\n');
    assert.equal(dirtyTracked(repo), true, 'an untracked file is ignored, a modified tracked file is not');
    writeFileSync(join(repo, 'untracked.txt'), 'x\n');
    git('checkout', '--', 'a.txt');
    assert.equal(dirtyTracked(repo), false, 'untracked files are ignored, as git archive ignores them');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  // `proof:clean` unpacks HEAD with `git archive`, which carries no `.git` — the gate must run there
  // (CI, a tarball, the clean-install proof's own suite) and report no commit rather than throw.
  const dir = mkdtempSync(join(tmpdir(), 'deploy-bars-nogit-'));
  try {
    assert.equal(head(dir), null);
    assert.equal(dirtyTracked(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('end to end: `--list` exits 0 and `--only 3` runs the real honesty proof through the gate', (t) => {
  const listed = spawnSync(process.execPath, ['scripts/deploy-bars.mjs', '--list'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.match(/proves: pnpm proof:/g).length, 4);

  // The real gate recompiles dist. Other test files launch the CLI in parallel,
  // so a build in ROOT can expose a partially written module to a different test.
  const fixture = mkdtempSync(join(tmpdir(), 'presencekit-gate-build-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  for (const entry of ['src', 'docs', 'scripts', 'tsconfig.json', 'package.json']) {
    cpSync(join(ROOT, entry), join(fixture, entry), { recursive: true });
  }
  symlinkSync(join(ROOT, 'node_modules'), join(fixture, 'node_modules'), 'junction');
  const one = spawnSync(process.execPath, ['scripts/deploy-bars.mjs', '--only', '3'], {
    cwd: fixture,
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.equal(one.status, 0, one.stdout + one.stderr);
  assert.match(one.stdout, /build — compiling once before the bars/);
  // The build is a prerequisite of bar 3, not a fifth bar: it prints before the first bar row.
  assert.ok(one.stdout.indexOf('build — compiling') < one.stdout.indexOf('bar 3  honest-checks'));
  assert.match(one.stdout, /bar 3 {2}honest-checks — no check is a fake pass/);
  assert.match(one.stdout, /1 passed · 0 failed · 1 bar\(s\)/);
});
