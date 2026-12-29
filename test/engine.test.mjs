import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, PresenceEngine, createNullDiscoveryProvider, healthSummary } from '../dist/index.js';
import { PAGE_V1, PAGE_V2, fakeFetcher } from './helpers/fixtures.mjs';

const URL = 'https://directory.example.com/partners/acme-sync';

function makeEngine(routes, overrides = {}) {
  const fetcher = fakeFetcher(routes);
  const store = new MemoryStore();
  const engine = new PresenceEngine({
    store,
    fetcher,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
    fetchMode: 'third-party',
    ...overrides,
  });
  return { engine, store, fetcher };
}

test('engine: import pins a URL, distils it, scores it three ways and records an event', async () => {
  const { engine, store } = makeEngine({ [URL]: PAGE_V1 });
  await engine.init();
  const [result] = await engine.importUrls([URL], { ownerId: 'owner-1' });
  assert.equal(result.created, true);
  assert.equal(result.error, null);
  assert.equal(result.listing.status, 'verified');
  assert.equal(result.listing.howWeKnow, 'imported');
  assert.equal(result.listing.name, 'Acme Sync');
  assert.deepEqual(result.health.map((s) => s.axis).sort(), ['allowed', 'content', 'performance']);

  const stored = await store.getListing(result.listing.id);
  assert.equal(stored.url, URL);
  const events = await store.listEvents(result.listing.id, 10);
  assert.equal(events[0].type, 'imported');
  assert.equal(events[0].data.url, URL);
});

test('engine: re-importing the same URL is one row, not two', async () => {
  const { engine, store } = makeEngine({ [URL]: PAGE_V1 });
  await engine.init();
  await engine.importUrls([URL], { ownerId: 'owner-1' });
  const [second] = await engine.importUrls([`${URL}/?utm_source=reimport`], { ownerId: 'owner-1' });
  assert.equal(second.created, false);
  assert.equal((await store.listListings()).length, 1);
  assert.equal((await store.listEvents(second.listing.id, 10)).at(-1).type, 'checked');
});

test('engine: a check against a changed page produces drift with the URL and the field', async () => {
  const routes = { [URL]: PAGE_V1 };
  const { engine } = makeEngine(routes);
  await engine.init();
  const [imported] = await engine.importUrls([URL], { ownerId: 'owner-1' });
  routes[URL] = PAGE_V2;
  const [check] = await engine.check({ ids: [imported.listing.id] });
  assert.equal(check.error, null);
  assert.equal(check.drift.url, URL);
  assert.ok(check.drift.counts.material >= 1);
  assert.ok(check.drift.changes.some((c) => c.field === 'description' && c.severity === 'material'));
  assert.ok(check.health.find((s) => s.axis === 'content').checks.some((c) => c.id === 'content.page-stable' && c.ok === true));
});

test('engine: diff reads the latest two observations from the store', async () => {
  const routes = { [URL]: PAGE_V1 };
  const { engine } = makeEngine(routes);
  await engine.init();
  await engine.importUrls([URL], { ownerId: 'owner-1' });
  routes[URL] = PAGE_V2;
  await engine.check({ urls: [URL] });
  const report = await engine.diff(URL);
  assert.ok(report);
  assert.equal(report.changes.length > 0, true);
  assert.notEqual(report.fromObservationId, report.toObservationId);
});

test('engine: diff before any check returns null rather than inventing a baseline', async () => {
  const { engine } = makeEngine({ [URL]: PAGE_V1 });
  await engine.init();
  await engine.importUrls([URL], { ownerId: 'owner-1' });
  assert.equal(await engine.diff(URL), null);
});

test('engine: list summarises three axes plus drift and last-checked', async () => {
  const { engine } = makeEngine({ [URL]: PAGE_V1 });
  await engine.init();
  await engine.importUrls([URL], { ownerId: 'owner-1' });
  const [summary] = await engine.list();
  assert.equal(summary.listing.url, URL);
  assert.equal(summary.health.length, 3);
  assert.equal(healthSummary(summary.health).allowed, 'healthy');
  assert.match(summary.lastCheckedAt, /^\d{4}-\d{2}-\d{2}T/, 'last checked is a real timestamp');
});

test('engine: a fetch failure is reported, never silently swallowed, and keeps the row', async () => {
  const { engine, store } = makeEngine({
    [URL]: () => {
      throw new Error('connect ECONNREFUSED');
    },
  });
  await engine.init();
  const [result] = await engine.importUrls([URL], { ownerId: 'owner-1' });
  assert.match(result.error, /ECONNREFUSED/);
  assert.equal(result.observation, null);
  assert.equal(result.listing.status, 'target', 'nothing was verified, so it stays a target');
  assert.equal((await store.listListings()).length, 1);
  assert.equal((await store.listEvents(result.listing.id, 5)).at(-1).type, 'note');
});

test('engine: owner is opaque input, and one owner never sees another owner rows', async () => {
  const { engine } = makeEngine({
    'https://a.example/one': PAGE_V1,
    'https://b.example/two': PAGE_V1,
  });
  await engine.init();
  await engine.importUrls(['https://a.example/one'], { ownerId: 'owner-1' });
  await engine.importUrls(['https://b.example/two'], { ownerId: 'owner-2' });
  assert.equal((await engine.list({ ownerId: 'owner-1' })).length, 1);
  assert.equal((await engine.list({ ownerId: 'owner-2' }))[0].listing.url, 'https://b.example/two');
});

test('engine: status transitions are gated by the state machine and recorded', async () => {
  const { engine, store } = makeEngine({ [URL]: PAGE_V1 });
  await engine.init();
  const [imported] = await engine.importUrls([URL], { ownerId: 'owner-1' });
  assert.equal(imported.listing.status, 'verified');
  const applied = await engine.transition(imported.listing.id, 'applied', 'staff-1');
  assert.equal(applied.status, 'applied');
  await assert.rejects(() => engine.transition(imported.listing.id, 'live'), /illegal transition/);
  const events = await store.listEvents(imported.listing.id, 10);
  assert.equal(events.at(-1).type, 'status_changed');
  assert.deepEqual(events.at(-1).data, { from: 'verified', to: 'applied' });
});

test('engine: null discovery provider answers with nothing and forces no network', async () => {
  const discovery = createNullDiscoveryProvider();
  assert.deepEqual(await discovery.query({ ownerId: 'owner-1', companyName: 'Acme' }), []);
  assert.equal(discovery.name, 'null');
});

test('engine: approved facts and performance arrive through ports, not hard-coded sources', async () => {
  const approvedFacts = {
    name: 'approved',
    async forOwner() {
      return {
        oneLiner: 'Acme Sync keeps your CRM in step with one API.',
        blocks: {},
        claims: [],
        canonicalUrls: [URL],
        logos: {},
      };
    },
  };
  const performance = {
    name: 'analytics',
    async sample() {
      return { listingId: 'x', referralSessions: 0, conversions: 0, windowDays: 30, capturedAt: '2026-12-08T00:00:00.000Z' };
    },
  };
  const { engine } = makeEngine({ [URL]: PAGE_V1 }, { approvedFacts, performance });
  await engine.init();
  const [result] = await engine.importUrls([URL], { ownerId: 'owner-1' });
  const content = result.health.find((s) => s.axis === 'content');
  const perf = result.health.find((s) => s.axis === 'performance');
  assert.ok(content.checks.some((c) => c.id === 'content.approved-copy' && c.ok !== null));
  assert.equal(perf.status, 'degraded');
  assert.equal(perf.checks.find((c) => c.id === 'performance.referral-sessions').ok, false);
});
