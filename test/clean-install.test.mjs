import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordSuiteChecks, parseTestCounts, unexplainedSkips, validRef, summarizeFailures, parseArgs, proofTestEnv } from '../scripts/clean-install-proof.mjs';

// Captured verbatim from `pnpm test` (node 23 spec reporter), so the parser is tested against the
// bytes it will actually see rather than a hand-written approximation.
const SUMMARY = `﹣ postgres adapter: real server conformance, when PRESENCEKIT_TEST_PG_URL is set (0.5ms) # set PRESENCEKIT_TEST_PG_URL to run the postgres conformance suite against a real server
ℹ tests 183
ℹ suites 0
ℹ pass 182
ℹ fail 0
ℹ cancelled 0
ℹ skipped 1
ℹ todo 0
ℹ duration_ms 10020.21
`;

test('clean-install proof: reads the reporter summary it will actually parse', () => {
  assert.deepEqual(parseTestCounts(SUMMARY), {
    tests: 183, suites: 0, pass: 182, fail: 0, cancelled: 0, skipped: 1, todo: 0,
  });
});

test('clean-install proof: an output with no summary parses to nothing (so "zero tests" is detectable)', () => {
  assert.deepEqual(parseTestCounts('pnpm: command not found\n'), {});
  assert.equal(parseTestCounts('').tests, undefined);
});

test('clean-install proof: a green run of nothing is a failure, not a pass', () => {
  const problems = summarizeFailures({ exitCode: 0, counts: {}, skips: [] });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no tests/);
});

test('clean-install proof: failures and unaccounted tests are named', () => {
  const problems = summarizeFailures({
    exitCode: 1,
    counts: { tests: 10, pass: 8, fail: 1, skipped: 0 },
    skips: [],
  });
  assert.ok(problems.some((p) => /exited 1/.test(p)));
  assert.ok(problems.some((p) => /1 test\(s\) failed/.test(p)));
  assert.ok(problems.some((p) => /only 9 accounted for/.test(p)));
});

test('clean-install proof: a skip with a reason passes; the same skip without one fails', () => {
  assert.deepEqual(unexplainedSkips(SUMMARY), []);
  const bare = '﹣ postgres adapter: real server conformance (0.5ms)\n';
  assert.deepEqual(unexplainedSkips(bare), ['﹣ postgres adapter: real server conformance (0.5ms)']);
  const problems = summarizeFailures({
    exitCode: 0,
    counts: { tests: 1, pass: 0, fail: 0, skipped: 1 },
    skips: unexplainedSkips(bare),
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unexplained skip/);
});

test('clean-install proof: a fully accounted run has nothing to report', () => {
  const problems = summarizeFailures({
    exitCode: 0,
    counts: parseTestCounts(SUMMARY),
    skips: unexplainedSkips(SUMMARY),
  });
  assert.deepEqual(problems, []);
});

test('clean-install proof: pnpm\'s literal -- is ignored, and --ref never swallows a flag', () => {
  const parsed = parseArgs(['--', '--offline', '--ref', 'feat/clean-install-proof']);
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.options.ref, 'feat/clean-install-proof');
  assert.equal(parsed.options.offline, true);
  assert.match(parseArgs(['--ref']).error, /needs a value/);
  assert.match(parseArgs(['--ref', '--offline']).error, /invalid ref/);
  assert.equal(parseArgs(['-h']).options.help, true);
  assert.match(parseArgs(['--nope']).error, /unknown argument --nope/);
});

test('clean-install proof: refs that could be read as flags or shell syntax are rejected', () => {
  for (const ref of ['--upload-pack=evil', 'feat/two words', '', 'a\u0000b', null]) {
    assert.equal(validRef(ref), false, `${JSON.stringify(ref)} must be rejected`);
  }
  for (const ref of ['HEAD', 'main', 'feat/clean-install-proof', 'v0.1.0', '45c4982']) {
    assert.equal(validRef(ref), true, `${ref} must be accepted`);
  }
});

/* --------------------------------------------------------------------------------- TAP / piped */

/**
 * Node 22.22.2 prints TAP as soon as its stdout is a pipe — which is every CI run and every
 * `pnpm proof:deploy`. These are captured verbatim from `node --test test/sqlite-lazy.test.mjs`
 * under 22.22.2 with stdout piped, so the parser is tested against the bytes CI will produce.
 */
const TAP_SUMMARY = `TAP version 13
# Subtest: importing the kernel does not load node:sqlite
ok 1 - importing the kernel does not load node:sqlite
  ---
  duration_ms: 62.2
  type: 'test'
  ...
ok 2 - the built adapter has no static node:sqlite import
  ---
  duration_ms: 0.6
  type: 'test'
  ...
1..2
# tests 2
# suites 0
# pass 2
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 367.002417
`;

test('clean-install proof: the TAP summary CI actually emits parses to the same counts', () => {
  assert.deepEqual(parseTestCounts(TAP_SUMMARY), {
    tests: 2, suites: 0, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0,
  });
  // …and a per-test line (`# Subtest:`) or a duration is never mistaken for a total.
  assert.deepEqual(parseTestCounts('# Subtest: tests 9\ntests 9\n'), {});
});

test('clean-install proof: a TAP run is not "a green run of nothing"', () => {
  const problems = summarizeFailures({
    exitCode: 0,
    counts: parseTestCounts(TAP_SUMMARY),
    skips: unexplainedSkips(TAP_SUMMARY),
  });
  assert.deepEqual(problems, []);
});

test('clean-install proof: TAP skip reasons are read in both directions', () => {
  const explained = 'ok 7 - postgres adapter: real server conformance # SKIP set PRESENCEKIT_TEST_PG_URL to run it\n';
  const bare = 'ok 7 - postgres adapter: real server conformance # SKIP\n';
  assert.deepEqual(unexplainedSkips(explained), []);
  assert.equal(unexplainedSkips(bare).length, 1);
  assert.match(unexplainedSkips(bare)[0], /postgres adapter/);

  const problems = summarizeFailures({ exitCode: 0, counts: { tests: 1, pass: 0, skipped: 1, fail: 0 }, skips: unexplainedSkips(bare) });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unexplained skip/);
});

test('clean-install proof: an incomplete or contradictory summary is a failure', () => {
  const partial = parseTestCounts('# tests 650\n# pass 649\n# fail 0\n# skipped 0\n# todo 0\n# cancelled 0\n');
  const problems = summarizeFailures({ exitCode: 0, counts: partial, skips: [] });
  assert.ok(problems.some((p) => /650 tests reported but only 649 accounted for/.test(p)), problems.join(' | '));

  const truncated = summarizeFailures({ exitCode: 0, counts: parseTestCounts('# tests 650\n'), skips: [] });
  assert.ok(truncated.some((p) => /650 tests reported but only 0 accounted for/.test(p)), truncated.join(' | '));

  const zero = summarizeFailures({ exitCode: 0, counts: parseTestCounts('1..0\n# tests 0\n'), skips: [] });
  assert.ok(zero.some((p) => /no tests/.test(p)), zero.join(' | '));

  const failed = summarizeFailures({ exitCode: 1, counts: parseTestCounts('# tests 2\n# pass 1\n# fail 1\n'), skips: [] });
  assert.ok(failed.some((p) => /exited 1/.test(p)) && failed.some((p) => /1 test\(s\) failed/.test(p)), failed.join(' | '));
});

test('clean-install proof: the suite is asked for one stable reporter', () => {
  const env = proofTestEnv({ NODE_OPTIONS: '--max-old-space-size=4096' });
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=4096 --test-reporter=spec');
  assert.equal(proofTestEnv({}).NODE_OPTIONS, '--test-reporter=spec');
  assert.equal(proofTestEnv({ NODE_OPTIONS: '' }).NODE_OPTIONS, '--test-reporter=spec');
});

test('the exit checks reject a zero-exit suite with an incomplete summary', () => {
  const failedChecks = stdout => {
    const failed = [];
    recordSuiteChecks({ code: 0, stdout }, 1, (name, ok, detail) => {
      if (!ok) failed.push({ name, detail });
    });
    return failed;
  };
  assert.deepEqual(failedChecks(SUMMARY), []);
  const complete = '# tests 650\n# pass 650\n# fail 0\n# skipped 0\n# todo 0\n# cancelled 0\n';
  assert.deepEqual(failedChecks(complete), []);
  const partial = failedChecks(complete.replace('pass 650', 'pass 649'));
  assert.equal(partial.length, 1);
  assert.match(partial[0].detail, /only 649 accounted for/);
  assert.ok(failedChecks(complete.replace('# fail 0\n', '')).length);
  assert.ok(failedChecks(complete.replace('pass 650', 'pass 649').replace('cancelled 0', 'cancelled 1')).length);
});
