import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, PresenceEngine, startServer, openApiDocument } from '../dist/index.js';
import { PAGE_V1, PAGE_V2, fakeFetcher } from './helpers/fixtures.mjs';

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';
const routes = { [LISTING_URL]: PAGE_V1 };
const fetcher = fakeFetcher(routes);
const store = new MemoryStore();
const engine = new PresenceEngine({ store, fetcher, now: () => new Date('2026-12-08T12:00:00.000Z') });

let server;
let alice;
let bob;

before(async () => {
  await engine.init();
  server = await startServer({
    engine,
    port: 0,
    tokens: { 'tok-alice': 'owner-alice', 'tok-bob': 'owner-bob' },
  });
  alice = { authorization: 'Bearer tok-alice', 'content-type': 'application/json' };
  bob = { authorization: 'Bearer tok-bob', 'content-type': 'application/json' };
});

after(async () => {
  await server.close();
});

async function call(path, { method = 'GET', headers = alice, body } = {}) {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { status: response.status, json, text };
}

test('rest: unauthenticated requests are refused', async () => {
  const root = await call('/', { headers: {} });
  assert.equal(root.status, 200, 'the index is public');
  const listings = await call('/api/listings', { headers: {} });
  assert.equal(listings.status, 401);
  const unknown = await call('/api/listings', { headers: { authorization: 'Bearer nope' } });
  assert.equal(unknown.status, 401);
});

test('rest: the OpenAPI document describes the routes it serves', async () => {
  const { status, json } = await call('/openapi.json', { headers: {} });
  assert.equal(status, 200);
  assert.equal(json.openapi, '3.1.0');
  for (const path of ['/api/listings', '/api/listings/{id}', '/api/listings/{id}/check', '/api/listings/{id}/diff', '/api/listings/{id}/status']) {
    assert.ok(json.paths[path], `openapi missing ${path}`);
  }
  assert.deepEqual(openApiDocument().info.title, 'presencekit');
});

test('rest: import returns three independent axes with their checks', async () => {
  const { status, json } = await call('/api/listings', { method: 'POST', body: { url: LISTING_URL } });
  assert.equal(status, 201, JSON.stringify(json));
  assert.equal(json.listing.url, LISTING_URL);
  assert.deepEqual(json.listing.axes.map((a) => a.axis).sort(), ['allowed', 'content', 'performance']);
  assert.ok(json.listing.axes[0].checks.length > 0, 'each score names its checks');
});

test('rest: list, read one, re-check and diff', async () => {
  const list = await call('/api/listings');
  assert.equal(list.status, 200);
  assert.equal(list.json.listings.length, 1);
  const id = list.json.listings[0].id;

  const one = await call(`/api/listings/${id}`);
  assert.equal(one.status, 200);
  assert.equal(one.json.listing.axes.length, 3);

  routes[LISTING_URL] = PAGE_V2;
  const checked = await call(`/api/listings/${id}/check`, { method: 'POST' });
  assert.equal(checked.status, 200);
  assert.ok(checked.json.drift.counts.material >= 1, 'material drift recorded');
  const diff = await call(`/api/listings/${id}/diff`);
  assert.equal(diff.status, 200);
  assert.ok(diff.json.diff.changes.length > 0);
});

test('rest: another owner cannot read, check or diff a listing — 404, not 403', async () => {
  const list = await call('/api/listings');
  const id = list.json.listings[0].id;
  assert.equal((await call(`/api/listings/${id}`, { headers: bob })).status, 404);
  assert.equal((await call(`/api/listings/${id}/check`, { method: 'POST', headers: bob })).status, 404);
  assert.equal((await call(`/api/listings/${id}/diff`, { headers: bob })).status, 404);
  const bobList = await call('/api/listings', { headers: bob });
  assert.equal(bobList.json.listings.length, 0);
});

test('rest: the status machine refuses an illegal move with 409', async () => {
  const list = await call('/api/listings');
  const id = list.json.listings[0].id;
  const bad = await call(`/api/listings/${id}/status`, { method: 'POST', body: { to: 'live' } });
  assert.equal(bad.status, 409);
  assert.match(bad.json.message, /illegal transition/);
  const ok = await call(`/api/listings/${id}/status`, { method: 'POST', body: { to: 'applied' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.listing.status, 'applied');
});

test('rest: a bad URL is rejected before any fetch happens', async () => {
  const before = fetcher.calls.length;
  const bad = await call('/api/listings', { method: 'POST', body: { url: 'javascript:alert(1)' } });
  assert.equal(bad.status, 400);
  assert.equal(fetcher.calls.length, before);
});

test('rest: /health needs no token', async () => {
  const health = await call('/health', { headers: {} });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
});
