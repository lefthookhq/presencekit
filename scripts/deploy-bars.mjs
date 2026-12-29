#!/usr/bin/env node
/**
 * `pnpm proof:deploy` — the four kernel deploy bars, in one gate.
 *
 * A release candidate must pass four checks. Each check has its own
 * proof, but they live as four separate commands, and "run all four" is exactly the instruction a
 * release manager skips the third time. This script is the gate: it runs each proof in the order the
 * release guide lists them, and exits 0 only when all four pass.
 *
 * What it does *not* do is trust the table below to stay honest:
 *
 *   - every bar names a `package.json` script and the script file it must run; if either is renamed
 *     the gate fails before it runs anything, so a bar cannot quietly stop being proven;
 *   - every `proof:*` script in `package.json` must be claimed by exactly one bar (the gate itself
 *     excepted). Add a fifth proof and `pnpm proof:deploy` fails until it is either a bar or a
 *     stated support proof — the same coverage invariant `proof:quickstart` applies to the README;
 *   - every bar names the document that explains its failure modes, and that file must exist;
 *   - the gate prints the commit it is proving. `proof:clean` archives HEAD, so uncommitted work is
 *     never covered: a dirty tracked tree is a usage error, not a silent partial pass.
 *
 *   pnpm proof:deploy                # all four bars, in release-check order
 *   pnpm proof:deploy -- --list      # the bar table, no proofs run
 *   pnpm proof:deploy -- --only 3    # one bar (by number or id)
 *   pnpm proof:deploy -- --offline   # forwarded to the clean-install proof only
 *   pnpm proof:deploy -- --no-build  # skip the build the gate runs before the bars
 *   pnpm proof:deploy -- --verbose   # stream each proof's own output
 *
 * Before the first bar the gate builds once, because bar 3 imports `dist/` and a checkout that has
 * never been built is exactly the tree CI starts from: without the build the gate reports bar 3 red
 * on a repo where nothing is wrong. `--no-build` exists to show that failure on purpose.
 *
 * Exit codes: 0 every bar passed, 1 a bar failed, 2 usage or shape error (missing script, doc,
 * uncovered proof, dirty tree). The checks run without publishing or deploying.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ the bars (docs/deploy-bars.md) */

export const BARS = [
  {
    bar: 1,
    id: 'clean-install',
    claim: 'the suite is green from a clean install',
    scriptKey: 'proof:clean',
    script: 'scripts/clean-install-proof.mjs',
    doc: 'docs/clean-install.md',
  },
  {
    bar: 2,
    id: 'registry-install',
    claim: 'the packed tarball installs into a scratch project and works through the CLI',
    scriptKey: 'proof:install',
    script: 'scripts/install-proof.mjs',
    doc: 'docs/install-proof.md',
  },
  {
    bar: 3,
    id: 'honest-checks',
    claim: 'no check is a fake pass — every ok:null names a reason and is excluded from the score',
    scriptKey: 'proof:honest',
    script: 'scripts/honesty-proof.mjs',
    doc: 'docs/honesty.md',
  },
  {
    bar: 4,
    id: 'quickstart',
    claim: 'the README quickstart runs verbatim against the installed tarball',
    scriptKey: 'proof:quickstart',
    script: 'scripts/quickstart-proof.mjs',
    doc: 'docs/quickstart-proof.md',
  },
];

/** The gate's own script lives in `package.json` too and is not a bar. */
export const GATE_KEY = 'proof:deploy';

/** A proof that exists to serve a bar rather than be one. Must be a written-down decision. */
export const SUPPORT_PROOFS = {};

const TIMEOUT_MS = 15 * 60 * 1000;

/* ------------------------------------------------------------------ pure helpers (unit-tested) */

export function parseArgs(argv) {
  const out = { list: false, only: null, json: false, offline: false, verbose: false, allowDirty: false, noBuild: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue; // pnpm forwards a literal `--`; npm strips it
    else if (arg === '--list') out.list = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--offline') out.offline = true;
    else if (arg === '--verbose') out.verbose = true;
    else if (arg === '--allow-dirty') out.allowDirty = true;
    else if (arg === '--no-build') out.noBuild = true;
    else if (arg === '--only') out.only = argv[++i] ?? '';
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  return out;
}

export class UsageError extends Error {}

/**
 * A bar is only a bar if the command it names still exists and still runs the script it says.
 * Anything else is a silent downgrade to "we clicked a button and it didn't crash".
 */
export function barProblems(bars, { scripts, docs }) {
  const problems = [];
  const seen = new Set();
  for (const bar of bars) {
    const label = `bar ${bar.bar} (${bar.id})`;
    if (seen.has(bar.id)) problems.push(`${label}: duplicate id`);
    seen.add(bar.id);
    if (typeof bar.claim !== 'string' || bar.claim.trim() === '') problems.push(`${label}: no claim`);
    const command = scripts[bar.scriptKey];
    if (command === undefined) {
      problems.push(`${label}: package.json has no \`${bar.scriptKey}\` script`);
    } else if (command !== `node ${bar.script}`) {
      problems.push(`${label}: \`${bar.scriptKey}\` runs \`${command}\`, expected \`node ${bar.script}\``);
    }
    if (!docs.has(bar.doc)) problems.push(`${label}: ${bar.doc} does not exist`);
  }
  return problems;
}

/**
 * Every `proof:*` script must be a bar or a declared support proof. Add `proof:foo` to package.json
 * without deciding which it is and the gate fails — a proof nobody runs is a proof that rots.
 */
export function uncoveredProofs(scripts, bars, { gateKey = GATE_KEY, support = SUPPORT_PROOFS } = {}) {
  const claimed = new Set(bars.map((bar) => bar.scriptKey));
  return Object.keys(scripts)
    .filter((key) => key.startsWith('proof:'))
    .filter((key) => key !== gateKey && !claimed.has(key) && !(key in support))
    .sort();
}

export function selectBars(bars, only) {
  if (only === null || only === undefined) return bars;
  const chosen = bars.filter((bar) => String(bar.bar) === String(only) || bar.id === only);
  if (chosen.length === 0) throw new UsageError(`--only ${only}: no bar with that number or id`);
  return chosen;
}

/** `--offline` is meaningful for the clean-install proof (frozen install from the local store). */
export function extraArgs(bar, opts) {
  return opts.offline && bar.scriptKey === 'proof:clean' ? ['--', '--offline'] : [];
}

export function formatTable(results) {
  const lines = [];
  const barWidth = 3;
  const idWidth = Math.max(...results.map((r) => r.id.length), 2);
  lines.push(`${'bar'.padEnd(barWidth)}  ${'state'.padEnd(6)}  ${'id'.padEnd(idWidth)}  time`);
  for (const result of results) {
    const state = result.ok === true ? 'ok' : result.ok === null ? 'skipped' : 'FAILED';
    const time = result.ms === null ? '-' : `${(result.ms / 1000).toFixed(1)}s`;
    lines.push(`${String(result.bar).padEnd(barWidth)}  ${state.padEnd(6)}  ${result.id.padEnd(idWidth)}  ${time}`);
  }
  return lines.join('\n');
}

export function summarize(results) {
  const failed = results.filter((r) => r.ok === false);
  const passed = results.filter((r) => r.ok === true);
  return { passed: passed.length, failed: failed.length, total: results.length };
}

/* ------------------------------------------------------------------ running */

export function runProcess(command, args, { verbose } = { verbose: false }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: verbose ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    let output = '';
    if (!verbose) {
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.stderr.on('data', (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => {
      output += `\n(proof:deploy timed out after ${TIMEOUT_MS / 1000}s and killed the proof)\n`;
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && signal === null, code, signal, ms: Date.now() - started, output });
    });
  });
}

export function runOne(scriptPath, args, opts = { verbose: false }) {
  return runProcess(process.execPath, [scriptPath, ...args], opts);
}

/**
 * Bar 3 imports `dist/`, so the gate compiles once before the first bar. A checkout that has never
 * been built — every CI run, every fresh clone — otherwise reports bar 3 red with nothing wrong in
 * the repo, which is the one failure a gate must never invent.
 */
export function buildStep(opts = { verbose: false }) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return runProcess(npm, ['run', 'build'], opts);
}

function tail(text, lines = 25) {
  const all = text.trimEnd().split('\n');
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const scripts = pkg.scripts ?? {};

  const docs = new Set(BARS.map((bar) => bar.doc).filter((doc) => existsSync(join(ROOT, doc))));
  const problems = barProblems(BARS, { scripts, docs });
  const uncovered = uncoveredProofs(scripts, BARS);
  for (const key of uncovered) {
    problems.push(`\`${key}\` is a proof neither in the bar table nor a declared support proof`);
  }

  if (opts.list || opts.json) {
    const table = BARS.map((bar) => ({
      bar: bar.bar,
      id: bar.id,
      claim: bar.claim,
      command: `pnpm ${bar.scriptKey}`,
      script: bar.script,
      doc: bar.doc,
    }));
    if (opts.json) {
      console.log(JSON.stringify({ commit: head(), bars: table, problems }, null, 2));
    } else {
      for (const bar of table) {
        console.log(`${bar.bar}  ${bar.id.padEnd(17)} ${bar.claim}`);
        console.log(`   proves: ${bar.command}  (${bar.script}; ${bar.doc})`);
      }
      if (problems.length > 0) {
        console.log('\nshape problems:');
        for (const problem of problems) console.log(`  - ${problem}`);
      }
    }
    process.exit(problems.length > 0 ? 2 : 0);
  }

  if (problems.length > 0) {
    console.error('proof:deploy: the bar table does not match the repo, so no bar was run:');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(2);
  }

  const commit = head();
  const where = commit === null ? 'the working tree (no git metadata)' : commit;
  const dirty = dirtyTracked();
  if (dirty && !opts.allowDirty) {
    console.error('proof:deploy: the tracked working tree is dirty.');
    console.error('  `proof:clean` archives HEAD, so uncommitted changes would not be proven.');
    console.error('  Commit them, or pass --allow-dirty to prove the last commit while it says so.');
    process.exit(2);
  }

  const chosen = selectBars(BARS, opts.only);
  console.log(`proof:deploy — proving ${where}${dirty ? ' (dirty tree: HEAD only)' : ''}`);
  console.log(`            ${chosen.length} of ${BARS.length} bar(s); local release checks\n`);

  if (!opts.noBuild) {
    console.log('build — compiling once before the bars (bar 3 imports dist/)');
    const built = await buildStep(opts);
    if (!built.ok) {
      console.log(`      FAILED (exit ${built.code ?? built.signal})`);
      if (!opts.verbose) console.log(`${tail(built.output).replace(/^/gm, '      | ')}\n`);
      console.log('not deploy ready: `pnpm build` failed, so no bar was run.');
      process.exit(1);
    }
    console.log(`      ok (${(built.ms / 1000).toFixed(1)}s)\n`);
  }

  const results = [];
  for (const bar of chosen) {
    console.log(`bar ${bar.bar}  ${bar.id} — ${bar.claim}`);
    const result = await runOne(join(ROOT, bar.script), extraArgs(bar, opts), opts);
    results.push({ ...result, bar: bar.bar, id: bar.id, doc: bar.doc });
    if (result.ok) {
      console.log(`      ok (${(result.ms / 1000).toFixed(1)}s)\n`);
    } else {
      console.log(`      FAILED (exit ${result.code ?? result.signal}) — failure modes: ${bar.doc}`);
      if (!opts.verbose) console.log(`${tail(result.output).replace(/^/gm, '      | ')}\n`);
      else console.log('');
    }
  }

  console.log(formatTable(results));
  const counts = summarize(results);
  console.log(`\n${counts.passed} passed · ${counts.failed} failed · ${counts.total} bar(s)`);
  if (counts.failed > 0) {
    console.log(`not deploy ready at ${where}: ${results.filter((r) => !r.ok).map((r) => `bar ${r.bar} (${r.id})`).join(', ')}`);
    process.exit(1);
  }
  if (chosen.length === BARS.length) {
    console.log(`deploy ready at ${where} — local release checks passed.`);
  }
}

/* Both are synchronous on purpose: they are read before the first await, and the gate must be able
 * to say which commit it is proving even when a proof is slow or hangs.
 *
 * Neither assumes a git checkout. `proof:clean` unpacks a commit with `git archive`, which carries no
 * `.git` — and the gate runs in that tree all the time (CI, a tarball, the clean-install proof's own
 * `pnpm test`). There the honest answer is "no commit to name", not an exception: `head()` returns
 * null and the header says it is proving the working tree. */
export function head(cwd = ROOT) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

export function dirtyTracked(cwd = ROOT) {
  try {
    return execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '';
  } catch {
    return false; // no repository: there is no HEAD to be dirty against
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    if (error instanceof UsageError) {
      console.error(`proof:deploy: ${error.message}`);
      process.exit(2);
    }
    console.error(error);
    process.exit(1);
  });
}
