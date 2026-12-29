#!/usr/bin/env node
/**
 * Clean-install proof — deploy bar #1, made executable.
 *
 *   pnpm proof:clean            # prove the checked-out commit installs and passes from nothing
 *   pnpm proof:clean -- --ref feat/some-branch --offline
 *
 * What it proves, in order, and why each step is here:
 *
 *   1. `git archive <ref>` unpacks the commit into an empty directory, so only *tracked* files
 *      exist. `node_modules/`, `dist/` and `.data/` are gitignored: if the suite leans on any of
 *      them it fails here and nowhere else. A developer checkout can hide that for months.
 *   2. `pnpm install --frozen-lockfile` succeeds and the lockfile is byte-identical afterwards.
 *      If the lockfile has drifted from package.json, the frozen install is what CI runs, so it is
 *      what gets proven.
 *   3. `pnpm test` (which runs `pretest` -> tsc, so a fresh build is part of the proof) exits 0
 *      with zero failures and at least one test.
 *   4. Every skipped test carries a stated reason (` # ...` on the skip line). A skip with no
 *      reason is the shape of a fake pass, and deploy bar #3 forbids one.
 *
 * No network is required when the pnpm store already holds the lockfile; pass `--offline` to make
 * that a hard requirement rather than a preference. The proof never writes into the repo: the
 * scratch directory lives under TMPDIR and is removed unless `--keep` is given.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/* ------------------------------------------------------------------ pure helpers (unit-tested) */

/**
 * The node test runner prints one summary block in two possible spellings, chosen by whether stdout
 * is a TTY — not by anything this proof controls:
 *
 *   spec (TTY):                        TAP (piped, which is every CI run and this proof):
 *     ℹ tests 183                        # tests 183
 *     ℹ pass 182                         # pass 182
 *     ℹ fail 0                           # fail 0
 *     ℹ skipped 1                        # skipped 1
 *
 * Node 22.22.2 falls back to TAP as soon as stdout is a pipe, so a parser that only knew `ℹ` read
 * *zero* counts on CI and reported "the suite reported no tests" for a green run. Parse both, and
 * match the key exactly so a per-test TAP line (`# Subtest: …`) or a duration cannot be mistaken for
 * a total. Parse rather than trust the exit code alone — a run that collected zero tests also exits 0.
 */
export function parseTestCounts(output) {
  const counts = {};
  for (const key of ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
    const match = output.match(new RegExp(`^(?:\\u2139|#)\\s+${key} (\\d+)$`, 'm'));
    if (match) counts[key] = Number(match[1]);
  }
  return counts;
}

/**
 * A skip must state why it did not run. The two reporters spell it differently:
 *
 *   spec: `﹣ name (0.5ms) # the reason`
 *   TAP:  `ok 3 - name # SKIP the reason`   (`# SKIP` with nothing after it is an unexplained skip)
 *
 * Return the skip lines that carry no reason in either spelling.
 */
export function unexplainedSkips(output) {
  const skipMarks = new Set(['\uFE63', '–', '—', '−']); // node's spec reporter: ﹣ / – / — / −
  const tapSkip = /^ok \d+ - .*#\s*SKIP(?:\s+(.*))?$/;
  const unexplained = [];
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    if (skipMarks.has(line[0])) {
      if (!/\s#\s*\S/.test(line)) unexplained.push(line);
      continue;
    }
    const tap = line.match(tapSkip);
    if (tap !== null && (tap[1] ?? '').trim() === '') unexplained.push(line);
  }
  return unexplained;
}

/**
 * The suite must print the same summary whatever the parent's stdout is. `--test-reporter=spec` is
 * settable through NODE_OPTIONS (verified on 22.22.2 and 24.24.0) and is inert for any child that is
 * not a test run, so the proof asks for one stable shape and still parses both.
 */
export function proofTestEnv(env = process.env) {
  const existing = (env.NODE_OPTIONS ?? '').trim();
  const options = existing === '' ? '--test-reporter=spec' : `${existing} --test-reporter=spec`;
  return { ...env, NODE_OPTIONS: options };
}

/** A commit/tag/branch name that cannot escape into shell syntax (we spawn without a shell anyway). */
export function validRef(ref) {
  return typeof ref === 'string' && ref.length > 0 && !/[\s\x00]/.test(ref) && !ref.startsWith('-');
}

export function summarizeFailures({ exitCode, counts, skips }) {
  const problems = [];
  if (exitCode !== 0) problems.push(`the suite exited ${exitCode}`);
  if (!counts.tests) problems.push('the suite reported no tests (a green run of nothing is not a pass)');
  if (counts.fail) problems.push(`${counts.fail} test(s) failed`);
  if (counts.tests) {
    if (counts.pass === undefined || counts.fail === undefined) problems.push('missing pass or fail count');
    if (counts.cancelled) problems.push(`${counts.cancelled} test(s) cancelled`);
    const accounted = (counts.pass ?? 0) + (counts.fail ?? 0) + (counts.skipped ?? 0) + (counts.todo ?? 0) + (counts.cancelled ?? 0);
    if (accounted !== counts.tests) problems.push(`${counts.tests} tests reported but only ${accounted} accounted for`);
  }
  for (const skip of skips) problems.push(`unexplained skip: ${skip}`);
  return problems;
}

// The process exit code comes exclusively from the checks recorded here.
// Printing a diagnostic by itself would let an incomplete suite exit zero.
export function recordSuiteChecks(suite, testMs, check) {
  const counts = parseTestCounts(suite.stdout);
  const skips = unexplainedSkips(suite.stdout);
  const problems = summarizeFailures({ exitCode: suite.code, counts, skips });
  const reporter = /^\u2139 tests \d+$/m.test(suite.stdout) ? 'spec' : /^# tests \d+$/m.test(suite.stdout) ? 'tap' : 'none';

  check('pnpm test exits 0', suite.code === 0, `${testMs} ms`);
  check('tests ran', Boolean(counts.tests), `${counts.tests ?? 0} tests, ${counts.pass ?? 0} pass, ${counts.fail ?? 0} fail, ${counts.skipped ?? 0} skipped (${reporter} summary)`);
  check('zero failures', (counts.fail ?? 0) === 0);
  check('every skip states a reason', skips.length === 0, skips.length ? skips.join('; ') : `${counts.skipped ?? 0} skip(s), each with a reason`);

  check('complete and consistent test summary', problems.length === 0, problems.join('; '));
}

/* ------------------------------------------------------------------------------- process bits */

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; if (options.echo) process.stderr.write(d); });
    child.stderr.on('data', (d) => { stderr += d; if (options.echo) process.stderr.write(d); });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}\n${error.message}` }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function pipeArchive(ref, dir) {
  return new Promise((resolve) => {
    const archive = spawn('git', ['-C', ROOT, 'archive', '--format=tar', ref], { stdio: ['ignore', 'pipe', 'pipe'] });
    const tar = spawn('tar', ['-x', '-C', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    archive.stderr.on('data', (d) => { err += d; });
    tar.stderr.on('data', (d) => { err += d; });
    archive.stdout.pipe(tar.stdin);
    archive.on('error', (e) => { err += e.message; });
    let done = 0;
    const finish = (code) => { if (++done === 2) resolve({ code, err }); };
    archive.on('close', (code) => finish(code));
    tar.on('close', (code) => finish(code));
  });
}

const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/**
 * Argument parsing is pure so it can be tested: pnpm forwards a literal `--` while npm strips it,
 * and `--ref` must never swallow a value that looks like a flag.
 */
export function parseArgs(argv) {
  const options = { ref: 'HEAD', offline: false, keep: false, verbose: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--ref') {
      if (argv[i + 1] === undefined) return { error: '--ref needs a value' };
      options.ref = argv[++i];
    } else if (arg === '--offline') options.offline = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else return { error: `unknown argument ${arg}` };
  }
  if (!validRef(options.ref)) return { error: `invalid ref ${JSON.stringify(options.ref)}` };
  return { options };
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    console.error(`clean-install-proof: ${parsed.error}`);
    return 2;
  }
  const { options } = parsed;
  if (options.help) {
    console.log('usage: node scripts/clean-install-proof.mjs [--ref <git ref>] [--offline] [--keep] [--verbose]');
    return 0;
  }

  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  };

  const resolved = await run('git', ['-C', ROOT, 'rev-parse', '--verify', `${options.ref}^{commit}`]);
  if (resolved.code !== 0) {
    console.error(`clean-install-proof: cannot resolve ref ${options.ref}\n${resolved.stderr.trim()}`);
    return 2;
  }
  const commit = resolved.stdout.trim();
  const pnpmVersion = (await run('pnpm', ['--version'])).stdout.trim();
  const scratch = mkdtempSync(join(tmpdir(), 'presencekit-clean-'));
  console.log(`clean install proof: ${options.ref} @ ${commit.slice(0, 12)} → ${scratch} (node ${process.version}, pnpm ${pnpmVersion})\n`);

  try {
    const extracted = await pipeArchive(commit, scratch);
    check('git archive unpacks the commit', extracted.code === 0, extracted.code === 0 ? basename(scratch) : extracted.err.trim());

    const entries = existsSync(scratch) ? readdirSync(scratch) : [];
    for (const required of ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'src', 'test']) {
      check(`tracked tree contains ${required}`, entries.includes(required));
    }
    for (const forbidden of ['node_modules', 'dist', '.data', '.presencekit']) {
      check(`no ${forbidden}/ in the unpacked tree (the suite must not need it)`, !entries.includes(forbidden));
    }
    if (results.some((r) => !r.ok)) return finish();

    const lockPath = join(scratch, 'pnpm-lock.yaml');
    const lockBefore = sha(lockPath);

    const installArgs = ['install', '--frozen-lockfile'];
    if (options.offline) installArgs.push('--offline');
    const installStart = Date.now();
    if (options.verbose) console.log(`install: pnpm ${installArgs.join(' ')} in ${scratch}`);
    const install = await run('pnpm', installArgs, { cwd: scratch, echo: options.verbose });
    const installMs = Date.now() - installStart;
    check('pnpm install --frozen-lockfile', install.code === 0, `${installMs} ms${options.offline ? ', offline' : ''}`);
    if (install.code !== 0) return finish(install.stderr);

    check('the lockfile is byte-identical after install', sha(lockPath) === lockBefore, 'a frozen install may not rewrite it');

    const testStart = Date.now();
    if (options.verbose) console.log(`suite: pnpm test in ${scratch}`);
    const suite = await run('pnpm', ['test'], { cwd: scratch, echo: options.verbose, env: proofTestEnv() });
    const testMs = Date.now() - testStart;
    recordSuiteChecks(suite, testMs, check);
    return finish();
  } finally {
    if (options.keep) console.log(`kept: ${scratch}`);
    else rmSync(scratch, { recursive: true, force: true });
  }

  function finish(detail = '') {
    const failed = results.filter((r) => !r.ok);
    console.log(`\n${results.length - failed.length} ok · ${failed.length} failed`);
    if (detail) console.log(detail.trim().split('\n').slice(-15).join('\n'));
    return failed.length === 0 ? 0 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
