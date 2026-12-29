import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  scoreAxis,
  computeHealth,
  auditHealth,
  auditScore,
  checkProblems,
  INAPPLICABLE_REASONS,
  REASON_FAMILY,
  REASON_KEYS,
  INAPPLICABLE_KEYS,
  UNMEASURED_KEYS,
  isInapplicableReason,
  extractFacts,
} from '../dist/index.js';
// The proof script exports its pure parts; importing it must not run the proof.
import { parseDocumentedReasons, runMatrix, summarize } from '../scripts/honesty-proof.mjs';

const DOC = new URL('../docs/honesty.md', import.meta.url);

/* ------------------------------------------------------------ the funnel */

test('scoreAxis refuses an inapplicable check that does not say why', () => {
  assert.throws(
    () => scoreAxis('content', [{ id: 'content.x', axis: 'content', ok: null, weight: 1, detail: 'skipped' }]),
    /content\.x: ok: null without a reason/,
  );
});

test('scoreAxis refuses a reason outside the vocabulary', () => {
  assert.throws(
    () =>
      scoreAxis('content', [
        { id: 'content.x', axis: 'content', ok: null, weight: 1, detail: 'skipped', reason: 'made-up' },
      ]),
    /unknown reason "made-up"/,
  );
});

test('scoreAxis refuses a check whose inapplicable boolean contradicts its reason', () => {
  // The boolean is a consumer's view of the reason, not a second opinion: an `inapplicable` reason
  // that leaves the flag off would say "nothing to ask" and "we could not answer" at once.
  assert.throws(
    () =>
      scoreAxis('content', [
        { id: 'content.x', axis: 'content', ok: null, weight: 1, detail: 'skipped', reason: 'no-canonical' },
      ]),
    /reason "no-canonical" is inapplicable but the row is not marked inapplicable/,
  );
  assert.throws(
    () =>
      scoreAxis('content', [
        { id: 'content.x', axis: 'content', ok: null, weight: 1, detail: 'skipped', reason: 'link-sample', inapplicable: true },
      ]),
    /reason "link-sample" is unmeasured but the row claims inapplicable/,
  );
});

test('scoreAxis refuses an applicable check that also disclaims itself', () => {
  assert.throws(
    () =>
      scoreAxis('content', [
        { id: 'content.x', axis: 'content', ok: true, weight: 1, detail: 'looks fine', reason: 'no-canonical' },
      ]),
    /must not carry a reason/,
  );
  assert.throws(
    () =>
      scoreAxis('content', [
        { id: 'content.x', axis: 'content', ok: true, weight: 1, detail: 'looks fine', inapplicable: true },
      ]),
    /must not be marked inapplicable/,
  );
});

test('scoreAxis refuses an axis with no checks at all', () => {
  assert.throws(() => scoreAxis('content', []), /no checks/);
});

test('scoreAxis refuses a duplicate check id and a misfiled check', () => {
  assert.throws(
    () =>
      scoreAxis('content', [
        { id: 'content.x', axis: 'content', ok: true, weight: 1, detail: 'a' },
        { id: 'content.x', axis: 'content', ok: true, weight: 1, detail: 'b' },
      ]),
    /duplicate check id/,
  );
  assert.throws(
    () => scoreAxis('content', [{ id: 'allowed.x', axis: 'allowed', ok: true, weight: 1, detail: 'a' }]),
    /filed under axis "allowed"/,
  );
});

test('scoreAxis excludes the weight of an inapplicable check from both sums', () => {
  const score = scoreAxis('content', [
    { id: 'content.a', axis: 'content', ok: true, weight: 1, detail: 'passed' },
    { id: 'content.b', axis: 'content', ok: null, weight: 9, detail: 'not applicable', reason: 'no-canonical', inapplicable: true },
  ]);
  assert.equal(score.score, 100, 'a null of weight 9 must not dilute a passing check of weight 1');
  assert.equal(score.status, 'healthy');
});

test('scoreAxis: an unmeasured row keeps a high score from reading healthy', () => {
  // The other family: the rule applied and the check could not answer it. The arithmetic is the
  // same (the null is excluded), but a partial read is not a pass, so the axis is `unknown`.
  const score = scoreAxis('content', [
    { id: 'content.a', axis: 'content', ok: true, weight: 9, detail: 'passed' },
    { id: 'content.b', axis: 'content', ok: null, weight: 1, detail: 'a budget left it unread', reason: 'link-sample' },
  ]);
  assert.equal(score.score, null);
  assert.equal(score.status, 'unknown');
});

test('scoreAxis: when nothing applies the score is null and the status is unknown, not zero', () => {
  const score = scoreAxis('content', [
    { id: 'content.a', axis: 'content', ok: null, weight: 3, detail: 'no input', reason: 'links-not-enabled', inapplicable: true },
  ]);
  assert.equal(score.score, null);
  assert.equal(score.status, 'unknown');
});

/* ------------------------------------------------------------ the audit */
test('checkProblems: a well-formed inapplicable check has nothing wrong with it', () => {
  assert.deepEqual(
    checkProblems({
      id: 'content.canonical-matches',
      axis: 'content',
      ok: null,
      weight: 2,
      detail: 'no canonical link on the page',
      reason: 'no-canonical',
      inapplicable: true,
    }),
    [],
  );
});

test('checkProblems: a well-formed unmeasured check has nothing wrong with it, and the families differ', () => {
  const row = {
    id: 'content.no-dead-links',
    axis: 'content',
    ok: null,
    weight: 2,
    detail: '2 of 4 outbound link(s) checked, 2 not checked (link budget)',
    reason: 'link-sample',
  };
  assert.deepEqual(checkProblems(row), []);
  assert.deepEqual(checkProblems({ ...row, inapplicable: true }), [
    'content.no-dead-links: reason "link-sample" is unmeasured but the row claims inapplicable',
  ]);
  assert.match(checkProblems({ ...row, reason: undefined })[0], /ok: null without a reason/);
});

test('auditHealth accepts the real model on a clean page and on a refused one', () => {
  for (const status of [200, 403]) {
    const scores = computeHealth({
      listing: {
        id: 'lst',
        url: 'https://directory.example.com/partners/acme',
        type: 'partner_directory',
        name: 'Acme',
        ownerId: 'o',
        claimState: 'claimable',
        status: 'verified',
        howWeKnow: 'imported',
        programUrl: null,
        lastCheckedAt: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        tags: [],
      },
      observation: {
        id: 'obs',
        listingId: 'lst',
        url: 'https://directory.example.com/partners/acme',
        fetchedAt: '2026-12-09T00:00:00.000Z',
        httpStatus: status,
        contentType: 'text/html',
        bytes: 10,
        contentHash: 'h',
        facts: extractFacts(
          '<html><head><title>Acme</title><meta name="description" content="Acme Sync keeps your CRM and billing tools in step with one API." /></head><body><h1>Acme</h1></body></html>',
          'https://directory.example.com/partners/acme',
        ),
        fetch: {
          mode: 'third-party',
          finalUrl: 'https://directory.example.com/partners/acme',
          attempts: 1,
          redirects: [],
          durationMs: 1,
          userAgent: 't',
          respectRobots: true,
        },
        snapshotId: null,
        rawHtml: null,
      },
    });
    const report = auditHealth(scores);
    assert.equal(report.ok, true, report.problems.join('; '));
    assert.equal(report.rows, 3);
    assert.ok(report.inapplicable > 0, 'the model must have at least one inapplicable check to make this meaningful');
    for (const reason of Object.keys(report.byReason)) assert.ok(isInapplicableReason(reason));
    if (status === 403) {
      assert.equal(scores.find((s) => s.axis === 'allowed').status, 'blocked');
      assert.equal(scores.find((s) => s.axis === 'allowed').score, null);
    }
  }
});

test('auditHealth catches a score that disagrees with its checks', () => {
  const scores = computeHealth({
    listing: {
      id: 'lst',
      url: 'https://directory.example.com/partners/acme',
      type: 'partner_directory',
      name: 'Acme',
      ownerId: 'o',
      claimState: 'claimable',
      status: 'verified',
      howWeKnow: 'imported',
      programUrl: null,
      lastCheckedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      tags: [],
    },
    observation: {
      id: 'obs',
      listingId: 'lst',
      url: 'https://directory.example.com/partners/acme',
      fetchedAt: '2026-12-09T00:00:00.000Z',
      httpStatus: 200,
      contentType: 'text/html',
      bytes: 10,
      contentHash: 'h',
      facts: extractFacts('<html><head><title>Acme</title></head><body></body></html>', 'https://directory.example.com/partners/acme'),
      fetch: {
        mode: 'third-party',
        finalUrl: 'https://directory.example.com/partners/acme',
        attempts: 1,
        redirects: [],
        durationMs: 1,
        userAgent: 't',
        respectRobots: true,
      },
      snapshotId: null,
      rawHtml: null,
    },
  });
  const tampered = scores.map((score) => (score.axis === 'content' ? { ...score, score: 100, status: 'healthy' } : score));
  const report = auditHealth(tampered);
  assert.equal(report.ok, false);
  assert.match(report.problems.join('\n'), /content: score 100 disagrees with its checks/);
});

test('auditScore: a blocked axis carrying a number is a defect', () => {
  const score = scoreAxis('allowed', [
    { id: 'allowed.access', axis: 'allowed', ok: false, weight: 3, detail: 'HTTP 403', blocked: true },
  ]);
  assert.equal(score.score, null);
  const audit = auditScore({ ...score, score: 42 });
  assert.match(audit.problems.join('\n'), /score 42 disagrees with its checks/);
});

test('auditScore: a high score reported healthy over an unmeasured row is a defect', () => {
  const score = scoreAxis('content', [
    { id: 'content.a', axis: 'content', ok: true, weight: 9, detail: 'passed' },
    { id: 'content.b', axis: 'content', ok: null, weight: 1, detail: 'unread', reason: 'link-sample' },
  ]);
  const audit = auditScore({ ...score, score: 90, status: 'healthy' });
  assert.match(audit.problems.join('\n'), /status "healthy" disagrees with its checks/);
  assert.match(audit.problems.join('\n'), /a unknown axis reports null/);
});

test('auditHealth catches a missing axis', () => {
  const scores = computeHealth({
    listing: {
      id: 'lst',
      url: 'https://directory.example.com/partners/acme',
      type: 'other',
      name: 'Acme',
      ownerId: 'o',
      claimState: 'claimable',
      status: 'verified',
      howWeKnow: 'imported',
      programUrl: null,
      lastCheckedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      tags: [],
    },
    observation: {
      id: 'obs',
      listingId: 'lst',
      url: 'https://directory.example.com/partners/acme',
      fetchedAt: '2026-12-09T00:00:00.000Z',
      httpStatus: 200,
      contentType: 'text/html',
      bytes: 10,
      contentHash: 'h',
      facts: extractFacts('<html><head><title>Acme</title></head></html>', 'https://directory.example.com/partners/acme'),
      fetch: {
        mode: 'third-party',
        finalUrl: 'https://directory.example.com/partners/acme',
        attempts: 1,
        redirects: [],
        durationMs: 1,
        userAgent: 't',
        respectRobots: true,
      },
      snapshotId: null,
      rawHtml: null,
    },
  });
  const report = auditHealth(scores.filter((score) => score.axis !== 'performance'));
  assert.equal(report.ok, false);
  assert.match(report.problems.join('\n'), /performance: expected exactly one score row, found 0/);
});

/* ------------------------------------------------------------ doc parity */

test('the vocabulary in code and in docs/honesty.md are the same reasons, in two named families', async () => {
  const documented = parseDocumentedReasons(await readFile(DOC, 'utf8'));
  assert.deepEqual(documented, [...REASON_KEYS].sort());
  assert.equal(Object.keys(INAPPLICABLE_REASONS).length, REASON_KEYS.length);
  assert.equal(INAPPLICABLE_KEYS.length + UNMEASURED_KEYS.length, REASON_KEYS.length, 'every reason belongs to exactly one family');
  assert.deepEqual(
    Object.keys(REASON_FAMILY).sort(),
    [...REASON_KEYS].sort(),
    'the family map and the vocabulary are the same set — a reason with no family would be unenforceable',
  );
  assert.ok(INAPPLICABLE_KEYS.length >= 8, 'the eight original reasons are all inapplicable');
  for (const text of Object.values(INAPPLICABLE_REASONS)) assert.ok(text.length > 20, 'every reason carries its explanation');
});

test('the proof matrix is honest and exercises every reason in the vocabulary', async () => {
  const kernel = await import('../dist/index.js');
  const documented = parseDocumentedReasons(await readFile(DOC, 'utf8'));
  const { rows, byReason, missing, reasonless } = await runMatrix(kernel);
  const result = summarize(rows, byReason, missing, documented, reasonless);
  assert.equal(result.ok, true, result.problems.join('\n'));
  assert.deepEqual(missing, []);
  assert.deepEqual(reasonless, []);
  assert.equal(Object.keys(result.byReason).length, REASON_KEYS.length);
  assert.ok(result.totals.rows >= 60, 'three rows per context');
});

test('summarize fails on an undocumented reason and on a documented reason that never fires', () => {
  const rows = [{ name: 'x', report: { problems: [], rows: 3, inapplicable: 1, checks: 3 } }];
  const byReason = new Map([['invented-reason', { count: 1, contexts: new Set(['x']), checks: new Set(['content.x']), axes: new Set(['content']) }]]);
  const result = summarize(rows, byReason, ['no-canonical'], ['no-canonical'], []);
  assert.equal(result.ok, false);
  const notes = result.checks.map((check) => check.note).join('\n');
  assert.match(notes, /undocumented: invented-reason/);
  assert.match(notes, /documented but never produced: no-canonical/);
});
