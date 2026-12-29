import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, PresenceEngine, computeHealth, extractFacts, healthSummary } from '../dist/index.js';
import { PAGE_V1, fakeFetcher } from './helpers/fixtures.mjs';

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';

function listing(overrides = {}) {
  return {
    id: 'lst_test',
    url: LISTING_URL,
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

function observation(html, { status = 200, id = 'obs_1', finalUrl = LISTING_URL, contentType = 'text/html' } = {}) {
  return {
    id,
    listingId: 'lst_test',
    url: LISTING_URL,
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: status,
    contentType,
    bytes: html.length,
    contentHash: `${id}-hash`,
    facts: extractFacts(html, finalUrl),
    fetch: { mode: 'third-party', finalUrl, attempts: 1, redirects: [], durationMs: 3, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

const WAF_PAGE = '<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>';

test('blocked: a 403 with a WAF body is blocked on every readable axis, not unhealthy', () => {
  const scores = computeHealth({ listing: listing(), observation: observation(WAF_PAGE, { status: 403 }) });
  const summary = healthSummary(scores);
  assert.equal(summary.allowed, 'blocked');
  assert.equal(summary.content, 'blocked');
  assert.equal(summary.performance, 'unknown', 'performance stays unknown, never blocked');
  const allowed = scores.find((s) => s.axis === 'allowed');
  assert.equal(allowed.score, null, 'a blocked axis has no score');
  assert.equal(allowed.checks.length, 1);
  assert.equal(allowed.checks[0].blocked, true);
  assert.match(allowed.checks[0].detail, /access refused/);
});

test('blocked: 401 and 451 are refused too, and 404 is still a failure', () => {
  for (const status of [401, 403, 451]) {
    const summary = healthSummary(computeHealth({ listing: listing(), observation: observation(WAF_PAGE, { status }) }));
    assert.equal(summary.allowed, 'blocked', `HTTP ${status} should be blocked`);
  }
  const notFound = healthSummary(computeHealth({ listing: listing(), observation: observation('', { status: 404 }) }));
  assert.equal(notFound.allowed, 'unhealthy', '404 is gone, not blocked');
});

test('blocked: the two axes say different things — allowed knows why, content never looked', () => {
  const scores = computeHealth({ listing: listing(), observation: observation(WAF_PAGE, { status: 403 }) });
  const content = scores.find((s) => s.axis === 'content');
  assert.equal(content.checks[0].id, 'content.readable');
  assert.equal(content.checks[0].ok, null);
  assert.equal(content.checks[0].blocked, true);
  assert.match(content.checks[0].detail, /not evaluated/);
});

test('deeplink rot: a deep URL resolving to a shallower page is a product state, flagged on content', () => {
  const scores = computeHealth({
    listing: listing({ url: 'https://directory.example.com/partners/acme-sync/apply' }),
    observation: observation(PAGE_V1, { finalUrl: 'https://directory.example.com/partners' }),
  });
  const check = scores
    .find((s) => s.axis === 'content')
    .checks.find((c) => c.id === 'content.deeplink-intact');
  assert.ok(check, 'deeplink check ran');
  assert.equal(check.ok, false);
  assert.match(check.detail, /deeplink rotted/);
  assert.match(check.detail, /program page still exists/);
  assert.deepEqual(check.evidence, {
    pinnedUrl: 'https://directory.example.com/partners/acme-sync/apply',
    finalUrl: 'https://directory.example.com/partners',
    pinnedPath: '/partners/acme-sync/apply',
    finalPath: '/partners',
  });
});

test('deeplink rot: a same-depth redirect (locale or www) is not rot', () => {
  const scores = computeHealth({
    listing: listing({ url: 'https://directory.example.com/partners/acme-sync' }),
    observation: observation(PAGE_V1, { finalUrl: 'https://directory.example.com/en-US/partners/acme-sync' }),
  });
  const checks = scores.find((s) => s.axis === 'content').checks;
  assert.equal(checks.some((c) => c.id === 'content.deeplink-intact'), false);
});

test('blocked: a check against a refusing page records no drift at all', async () => {
  const routes = { [LISTING_URL]: PAGE_V1 };
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: fakeFetcher(routes), now: () => new Date('2026-12-08T12:00:00.000Z') });
  await engine.init();
  const [imported] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  routes[LISTING_URL] = { body: WAF_PAGE, status: 403 };
  const [checked] = await engine.check({ ids: [imported.listing.id] });
  assert.equal(checked.drift, null, 'a refused page must not look like the listing was deleted');
  const summary = healthSummary(checked.health);
  assert.equal(summary.allowed, 'blocked');
  const events = await store.listEvents(imported.listing.id, 10);
  const lastCheck = events.filter((e) => e.type === 'checked').at(-1);
  assert.equal(lastCheck.data.drift, null);
  assert.match(lastCheck.data.driftSkipped, /not readable/);
});

test('policy-blocked: a robots refusal is recorded as policy, not as a transport failure', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({
    store,
    fetcher: {
      async fetch(request) {
        throw new Error(`blocked by robots.txt: ${request.url}`);
      },
    },
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  const events = await store.listEvents(result.listing.id, 5);
  assert.equal(events.at(-1).data.reason, 'policy-blocked');
});
