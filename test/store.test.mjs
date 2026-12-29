import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MemoryStore,
  FsStore,
  SqliteStore,
  createPostgresStore,
  POSTGRES_SCHEMA_SQL,
  createStoreFromSpec,
} from '../dist/index.js';

const LISTING = {
  id: 'lst_1',
  url: 'https://a.example/listing',
  type: 'partner_directory',
  name: 'A',
  ownerId: 'owner-1',
  claimState: 'claimable',
  status: 'verified',
  howWeKnow: 'imported',
  programUrl: null,
  lastCheckedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  tags: ['ecosystem-x'],
};

function observation(id, listingId = LISTING.id, status = 200) {
  return {
    id,
    listingId,
    url: LISTING.url,
    fetchedAt: `2026-12-0${id.slice(-1)}T00:00:00.000Z`,
    httpStatus: status,
    contentType: 'text/html',
    bytes: 10,
    contentHash: `hash-${id}`,
    facts: { name: 'A', title: 'A', description: 'd', canonical: null, headings: [], categories: [], claims: [], links: [], images: [], jsonLdTypes: [], lang: 'en' },
    fetch: { mode: 'third-party', finalUrl: LISTING.url, attempts: 1, redirects: [], durationMs: 1, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

function score(axis, listingId = LISTING.id, value = 90) {
  return {
    listingId,
    observationId: 'obs_2',
    axis,
    score: value,
    status: 'healthy',
    checks: [{ id: `${axis}.x`, axis, ok: true, weight: 1, detail: 'ok' }],
    computedAt: '2026-12-02T00:00:00.000Z',
  };
}

async function conformance(store, label) {
  await store.init();
  try {
    await store.putListing(LISTING);
    assert.deepEqual(await store.getListing(LISTING.id), LISTING, `${label}: getListing round-trips`);
    assert.equal((await store.findListingByUrl(LISTING.url))?.id, LISTING.id, `${label}: findListingByUrl`);
    assert.equal(await store.findListingByUrl('https://a.example/nope'), null, `${label}: missing url is null`);

    await store.putListing({ ...LISTING, id: 'lst_2', url: 'https://b.example/listing', ownerId: 'owner-2', type: 'review_site', status: 'target', tags: [] });
    assert.equal((await store.listListings()).length, 2, `${label}: lists all`);
    assert.equal((await store.listListings({ ownerId: 'owner-1' })).length, 1, `${label}: filters owner`);
    assert.equal((await store.listListings({ status: ['target'] })).length, 1, `${label}: filters status`);
    assert.equal((await store.listListings({ type: ['review_site'] })).length, 1, `${label}: filters type`);
    assert.equal((await store.listListings({ tag: 'ecosystem-x' })).length, 1, `${label}: filters tag`);

    await store.appendObservation(observation('obs_1'));
    await store.appendObservation(observation('obs_2'));
    assert.equal((await store.latestObservation(LISTING.id))?.id, 'obs_2', `${label}: latest observation`);
    assert.equal((await store.previousObservation(LISTING.id))?.id, 'obs_1', `${label}: previous observation`);
    assert.deepEqual(
      (await store.listObservations(LISTING.id, 5)).map((o) => o.id),
      ['obs_1', 'obs_2'],
      `${label}: observations are chronological`,
    );
    assert.equal(await store.latestObservation('lst_2'), null, `${label}: no observations is null`);

    await store.appendHealthScores([score('allowed', LISTING.id, 70), score('content', LISTING.id, 80), score('performance', LISTING.id, 100)]);
    await store.appendHealthScores([score('content', LISTING.id, 55)]);
    const latest = await store.latestHealth(LISTING.id);
    assert.equal(latest.length, 3, `${label}: three axes, three rows`);
    assert.equal(latest.find((s) => s.axis === 'content')?.score, 55, `${label}: latest per axis is retained`);

    await store.appendEvent({ id: 'evt_1', listingId: LISTING.id, at: '2026-12-01T00:00:00.000Z', type: 'imported', actor: null, data: { url: LISTING.url } });
    await store.appendEvent({ id: 'evt_2', listingId: LISTING.id, at: '2026-12-02T00:00:00.000Z', type: 'drift', actor: 'staff-1', data: { counts: { material: 1 } } });
    const events = await store.listEvents(LISTING.id, 10);
    assert.deepEqual(events.map((e) => e.id), ['evt_1', 'evt_2'], `${label}: events append in order`);
  } finally {
    await store.close();
  }
}

test('store conformance: memory', async () => {
  await conformance(new MemoryStore(), 'memory');
});

test('store conformance: filesystem', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-fs-'));
  await conformance(new FsStore(dir), 'fs');
});

test('store conformance: sqlite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-sqlite-'));
  await conformance(new SqliteStore(join(dir, 'presence.db')), 'sqlite');
});

test('fs store survives a reopen (the data dir is the truth)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-fs-reopen-'));
  const first = new FsStore(dir);
  await first.init();
  await first.putListing(LISTING);
  await first.appendObservation(observation('obs_1'));
  await first.close();
  const second = new FsStore(dir);
  await second.init();
  assert.equal((await second.getListing(LISTING.id))?.url, LISTING.url);
  assert.equal((await second.latestObservation(LISTING.id))?.id, 'obs_1');
  await second.close();
});

test('sqlite store survives a reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-sqlite-reopen-'));
  const file = join(dir, 'presence.db');
  const first = new SqliteStore(file);
  await first.init();
  await first.putListing(LISTING);
  await first.appendHealthScores([score('allowed')]);
  await first.close();
  const second = new SqliteStore(file);
  await second.init();
  assert.equal((await second.getListing(LISTING.id))?.url, LISTING.url);
  assert.equal((await second.latestHealth(LISTING.id)).length, 1);
  await second.close();
});

test('store factory: memory / fs: / sqlite: specs resolve to adapters', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-factory-'));
  assert.equal((await createStoreFromSpec('memory')).name, 'memory');
  assert.equal((await createStoreFromSpec(`fs:${dir}/data`)).name, 'fs');
  assert.equal((await createStoreFromSpec(`sqlite:${dir}/x.db`)).name, 'sqlite');
  assert.equal((await createStoreFromSpec(`${dir}/bare`)).name, 'fs', 'a bare path is a data dir');
});

test('postgres adapter: schema declares every table the Store contract needs', () => {
  for (const table of ['presence_listings', 'presence_observations', 'presence_health_scores', 'presence_events']) {
    assert.ok(POSTGRES_SCHEMA_SQL.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `${table} declared`);
  }
});

test('postgres adapter: statements are parameterized, never string-interpolated', async () => {
  const calls = [];
  const client = {
    async query(text, values) {
      calls.push({ text, values });
      if (text.startsWith('CREATE')) return { rows: [] };
      if (text.includes('SELECT doc FROM presence_listings WHERE url')) return { rows: [] };
      return { rows: [] };
    },
  };
  const store = createPostgresStore(client);
  await store.init();
  await store.putListing(LISTING);
  await store.findListingByUrl("'; DROP TABLE presence_listings; --");
  await store.listListings({ ownerId: 'owner-1' });
  const insert = calls.find((call) => call.text.startsWith('INSERT INTO presence_listings'));
  assert.ok(insert.text.includes('$1') && insert.text.includes('$4'));
  assert.equal(insert.values[1], LISTING.url);
  const select = calls.find((call) => call.text.includes('WHERE url'));
  assert.ok(!select.text.includes('DROP TABLE'), 'injection attempt stays in the values array');
  assert.equal(select.values[0], "'; DROP TABLE presence_listings; --");
});

test('postgres adapter: real server conformance, when PRESENCEKIT_TEST_PG_URL is set', async (t) => {
  const url = process.env.PRESENCEKIT_TEST_PG_URL;
  if (!url) {
    t.skip('set PRESENCEKIT_TEST_PG_URL to run the postgres conformance suite against a real server');
    return;
  }
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url });
  await pool.query('DROP TABLE IF EXISTS presence_events, presence_health_scores, presence_observations, presence_listings');
  await conformance(createPostgresStore({ query: (text, values) => pool.query(text, values) }), 'postgres');
  await pool.end();
});
