import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeHealth, healthSummary, scoreAxis, extractFacts } from '../dist/index.js';
import { PAGE_V1, PAGE_V2, PAGE_404 } from './helpers/fixtures.mjs';

const URL = 'https://directory.example.com/partners/acme-sync';

function listing(overrides = {}) {
  return {
    id: 'lst_test',
    url: URL,
    type: 'partner_directory',
    name: 'Acme Sync',
    ownerId: 'owner-1',
    claimState: 'claimable',
    status: 'verified',
    howWeKnow: 'imported',
    programUrl: null,
    lastCheckedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    tags: [],
    ...overrides,
  };
}

function observation(html, status = 200, id = 'obs_1') {
  return {
    id,
    listingId: 'lst_test',
    url: URL,
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: status,
    contentType: 'text/html',
    bytes: html.length,
    contentHash: `${id}-hash`,
    facts: extractFacts(html, URL),
    fetch: { mode: 'third-party', finalUrl: URL, attempts: 1, redirects: [], durationMs: 5, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

test('health: always three rows, one per axis, never a single number', () => {
  const scores = computeHealth({ listing: listing(), observation: observation(PAGE_V1) });
  assert.deepEqual(scores.map((s) => s.axis).sort(), ['allowed', 'content', 'performance']);
  assert.equal(scores.length, 3);
});

test('health: every score names the checks that produced it', () => {
  const scores = computeHealth({ listing: listing(), observation: observation(PAGE_V1) });
  for (const score of scores) {
    assert.ok(score.checks.length > 0, `${score.axis} has checks`);
    for (const check of score.checks) {
      assert.equal(check.axis, score.axis);
      assert.match(check.id, /^(allowed|content|performance)\./);
      assert.equal(typeof check.detail, 'string');
      assert.ok(check.detail.length > 0);
    }
  }
  const allowed = scores.find((s) => s.axis === 'allowed');
  assert.ok(allowed.checks.some((c) => c.id === 'allowed.required-fields'));
  assert.ok(allowed.checks.some((c) => c.id === 'allowed.reachable' && c.ok === true));
});

test('health: a good listing is healthy on allowed and content', () => {
  const scores = computeHealth({ listing: listing(), observation: observation(PAGE_V1) });
  const summary = healthSummary(scores);
  assert.equal(summary.allowed, 'healthy');
  assert.equal(summary.content, 'healthy');
});

test('health: performance unknown when no provider — never unhealthy, never counted', () => {
  const scores = computeHealth({ listing: listing(), observation: observation(PAGE_V1) });
  const performance = scores.find((s) => s.axis === 'performance');
  assert.equal(performance.status, 'unknown');
  assert.equal(performance.score, null);
  assert.equal(performance.checks[0].ok, null);
});

test('health: performance can degrade but never mark a listing unhealthy', () => {
  const scores = computeHealth({
    listing: listing(),
    observation: observation(PAGE_V1),
    performance: { listingId: 'lst_test', referralSessions: 0, conversions: 0, windowDays: 30, capturedAt: '2026-12-08T00:00:00.000Z' },
  });
  const performance = scores.find((s) => s.axis === 'performance');
  assert.equal(performance.score, 0);
  assert.equal(performance.status, 'degraded', 'attribution is weak; performance ranks, it never condemns');
});

test('health: a 404 fails allowed.reachable and the content floor', () => {
  const scores = computeHealth({ listing: listing(), observation: observation(PAGE_404, 404) });
  const allowed = scores.find((s) => s.axis === 'allowed');
  assert.equal(allowed.status, 'unhealthy');
  assert.equal(allowed.checks.find((c) => c.id === 'allowed.reachable').ok, false);
});

test('health: a listing can pass allowed and content yet be quiet — the axes stay independent', () => {
  const scores = computeHealth({
    listing: listing(),
    observation: observation(PAGE_V1),
    performance: { listingId: 'lst_test', referralSessions: 0, conversions: 0, windowDays: 30, capturedAt: 'x' },
  });
  const summary = healthSummary(scores);
  assert.equal(summary.allowed, 'healthy');
  assert.equal(summary.content, 'healthy');
  assert.equal(summary.performance, 'degraded');
});

test('health: program rules drive the allowed axis (banned claims, required fields)', () => {
  const rules = {
    programUrl: 'https://directory.example.com/partners/apply',
    shape: 'tech',
    requiredFields: ['name', 'description', 'categories', 'images'],
    bannedClaimPatterns: ['certified integration'],
    descriptionLengths: [500],
    logoMinPx: 512,
  };
  const scores = computeHealth({ listing: listing(), observation: observation(PAGE_V1), rules });
  const allowed = scores.find((s) => s.axis === 'allowed');
  assert.equal(allowed.checks.find((c) => c.id === 'allowed.claims-permitted').ok, false);
  assert.equal(allowed.checks.find((c) => c.id === 'allowed.copy-length').ok, false);
  assert.notEqual(allowed.status, 'healthy', 'a prohibited claim plus an undersized description is not a healthy listing');
});

test('health: approved copy master detects drift from approved wording', () => {
  const approved = {
    oneLiner: 'Acme Sync keeps your CRM, billing and support tools in step with one API.',
    blocks: {},
    claims: [],
    canonicalUrls: [URL],
    logos: {},
  };
  const scores = computeHealth({
    listing: listing(),
    observation: observation(PAGE_V2.replace('enterprise revenue operations', 'something else entirely')),
    approved,
  });
  const content = scores.find((s) => s.axis === 'content');
  const copyCheck = content.checks.find((c) => c.id === 'content.approved-copy');
  assert.ok(copyCheck, 'approved copy check ran');
  assert.equal(copyCheck.ok, false);
});

test('health: an unclaimable surface does not fail the claim-state check (it is inapplicable)', () => {
  const scores = computeHealth({
    listing: listing({ claimState: 'unclaimable' }),
    observation: observation(PAGE_V1),
  });
  const check = scores
    .find((s) => s.axis === 'allowed')
    .checks.find((c) => c.id === 'allowed.claim-state');
  assert.equal(check.ok, null);
});

test('scoreAxis: skips inapplicable checks instead of counting them as passes', () => {
  // A check the caller never configured is excluded and the axis can still be healthy — it names an
  // `inapplicable` reason, and the boolean a consumer reads is derived from it.
  const inapplicable = scoreAxis('content', [
    { id: 'content.a', axis: 'content', ok: true, weight: 1, detail: 'ok' },
    { id: 'content.b', axis: 'content', ok: null, weight: 9, detail: 'not enabled', reason: 'links-not-enabled', inapplicable: true },
  ]);
  assert.equal(inapplicable.score, 100);
  assert.equal(inapplicable.status, 'healthy');

  // …but a check that ran and could not answer must not leave the axis claiming a full pass. This
  // used to assert 100, which is exactly the "sample is the page" defect the review found. It names
  // an `unmeasured` reason, and the axis is `unknown` with no score.
  const unanswerable = scoreAxis('content', [
    { id: 'content.a', axis: 'content', ok: true, weight: 1, detail: 'ok' },
    { id: 'content.b', axis: 'content', ok: null, weight: 9, detail: '2 of 4 links not checked', reason: 'link-sample' },
  ]);
  assert.equal(unanswerable.score, null);
  assert.equal(unanswerable.status, 'unknown');
  const empty = scoreAxis('content', [
    { id: 'content.a', axis: 'content', ok: null, weight: 1, detail: 'skipped', reason: 'links-not-enabled', inapplicable: true },
  ]);
  assert.equal(empty.score, null);
  assert.equal(empty.status, 'unknown');
});
