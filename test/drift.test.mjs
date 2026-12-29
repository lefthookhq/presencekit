import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffFacts, buildDriftReport, classifyField, hasMaterialDrift, driftWeight, extractFacts } from '../dist/index.js';
import { PAGE_V1, PAGE_V2, PAGE_V1_COSMETIC } from './helpers/fixtures.mjs';

const URL = 'https://directory.example.com/partners/acme-sync';

function obs(html, { status = 200, id = 'obs_1', fetchedAt = '2026-12-08T00:00:00.000Z' } = {}) {
  return {
    id,
    listingId: 'lst_test',
    url: URL,
    fetchedAt,
    httpStatus: status,
    contentType: 'text/html',
    bytes: html.length,
    contentHash: `${id}-hash`,
    facts: extractFacts(html, URL),
    fetch: { mode: 'third-party', finalUrl: URL, attempts: 1, redirects: [], durationMs: 1, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

test('drift: no change, no rows', () => {
  const changes = diffFacts(obs(PAGE_V1), obs(PAGE_V1, { id: 'obs_2' }));
  assert.deepEqual(changes, []);
});

test('drift: a first check has nothing to diff against and reports nothing', () => {
  assert.deepEqual(diffFacts(null, obs(PAGE_V1)), []);
});

test('drift: a material description change is reported with field, before and after', () => {
  const changes = diffFacts(obs(PAGE_V1), obs(PAGE_V2, { id: 'obs_2' }));
  const description = changes.find((c) => c.field === 'description');
  assert.ok(description);
  assert.equal(description.severity, 'material');
  assert.equal(description.kind, 'changed');
  assert.match(description.before, /one API/);
  assert.match(description.after, /enterprise revenue operations/);
});

test('drift: whitespace and entity churn is cosmetic, not material', () => {
  const changes = diffFacts(obs(PAGE_V1), obs(PAGE_V1_COSMETIC, { id: 'obs_2' }));
  const content = changes.filter((c) => c.severity !== 'cosmetic');
  assert.deepEqual(content, [], `unexpected non-cosmetic drift: ${JSON.stringify(content)}`);
});

test('drift: a removed link is material, an added one is cosmetic', () => {
  const removed = diffFacts(obs(PAGE_V1), obs(PAGE_V2, { id: 'obs_2' })).find((c) => c.field === 'links');
  assert.ok(removed);
  assert.equal(removed.kind, 'removed');
  assert.equal(removed.severity, 'material');
  assert.match(removed.note, /removed/);

  const added = diffFacts(
    obs(PAGE_V1),
    obs(PAGE_V1 + '<a href="https://acme.example/new">new</a>', { id: 'obs_2' }),
  ).find((c) => c.field === 'links');
  assert.equal(added.kind, 'added');
  assert.equal(added.severity, 'cosmetic');
});

test('drift: a status change is liveness — the listing may be gone', () => {
  const changes = diffFacts(obs(PAGE_V1), obs(PAGE_404(), { status: 404, id: 'obs_2' }));
  const status = changes.find((c) => c.field === 'httpStatus');
  assert.ok(status);
  assert.equal(status.severity, 'liveness');
  assert.equal(status.before, '200');
  assert.equal(status.after, '404');
});

test('drift: classifier is typed, not vibes', () => {
  assert.equal(classifyField('canonical', 'changed'), 'liveness');
  assert.equal(classifyField('programUrl', 'changed'), 'policy');
  assert.equal(classifyField('links', 'removed'), 'material');
  assert.equal(classifyField('links', 'added'), 'cosmetic');
  assert.equal(classifyField('title', 'changed'), 'cosmetic');
  assert.equal(classifyField('description', 'changed'), 'material');
});

test('drift: report carries the URL, both snapshot ids and counts by severity', () => {
  const previous = obs(PAGE_V1, { id: 'obs_1' });
  const next = obs(PAGE_V2, { id: 'obs_2', fetchedAt: '2026-12-09T00:00:00.000Z' });
  const report = buildDriftReport({ id: 'lst_test', url: URL }, previous, next);
  assert.equal(report.url, URL);
  assert.equal(report.fromObservationId, 'obs_1');
  assert.equal(report.toObservationId, 'obs_2');
  assert.equal(report.fromFetchedAt, previous.fetchedAt);
  assert.equal(report.toFetchedAt, next.fetchedAt);
  assert.ok(report.counts.material >= 1);
  assert.ok(hasMaterialDrift(report));
  assert.ok(driftWeight(report) > 0);
});

function PAGE_404() {
  return '<html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>';
}
