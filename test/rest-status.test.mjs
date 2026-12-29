import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_TRANSITIONS,
  LISTING_STATUSES,
  MemoryStore,
  PresenceEngine,
  canTransition,
  startServer,
  toolDefinitions,
} from '../dist/index.js';
import { PAGE_V1, fakeFetcher } from './helpers/fixtures.mjs';

/**
 * The kernel's status door, end to end: a real server on an ephemeral port, its own store.
 * Nothing here leans on state another test file left behind, so a 409's `from` is always the
 * status this file moved the listing to.
 */
const LISTING_URL = 'https://directory.example.com/partners/acme-sync';
const fetcher = fakeFetcher({ [LISTING_URL]: PAGE_V1 });
const store = new MemoryStore();
const engine = new PresenceEngine({ store, fetcher, now: () => new Date('2026-12-10T12:00:00.000Z') });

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
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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

let aliceListingId;

test('status: the door needs a session, and an unknown token is not one', async () => {
  const imported = await call('/api/listings', { method: 'POST', body: { url: LISTING_URL } });
  assert.equal(imported.status, 201, JSON.stringify(imported.json));
  aliceListingId = imported.json.listing.id;
  // An import pins the URL *and* checks it once, so the row arrives `verified`, not `target`:
  // `target` is a move back, which the walk below takes deliberately.
  assert.equal(imported.json.listing.status, 'verified');

  const anon = await call(`/api/listings/${aliceListingId}/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: { to: 'verified' } });
  assert.equal(anon.status, 401);
  assert.equal(anon.json.error, 'unauthorized');
  const badToken = await call(`/api/listings/${aliceListingId}/status`, { method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: { to: 'verified' } });
  assert.equal(badToken.status, 401);

  const unchanged = await call(`/api/listings/${aliceListingId}`);
  assert.equal(unchanged.json.listing.status, 'verified', 'a refused session moved nothing');
});

test('status: another owner moves nothing — 404, never 403 — and the row is untouched', async () => {
  const theirs = await call(`/api/listings/${aliceListingId}/status`, { method: 'POST', headers: bob, body: { to: 'verified' } });
  assert.equal(theirs.status, 404, 'another owner’s row is not found, not forbidden');
  assert.equal(theirs.json.error, 'not_found');
  const unknown = await call('/api/listings/lst_does_not_exist/status', { method: 'POST', body: { to: 'verified' } });
  assert.equal(unknown.status, 404);

  const unchanged = await call(`/api/listings/${aliceListingId}`);
  assert.equal(unchanged.json.listing.status, 'verified');
});

test('status: a missing or unknown word is a 400 that names the eight — never a 409', async () => {
  const cases = [
    ['no body at all', undefined],
    ['an empty object', {}],
    ['a word that is not a status', { to: 'shipped' }],
    ['a non-string', { to: 42 }],
    ['the empty string', { to: '' }],
  ];
  for (const [label, body] of cases) {
    const refused = await call(`/api/listings/${aliceListingId}/status`, { method: 'POST', body });
    assert.equal(refused.status, 400, `${label} answered ${refused.status}`);
    assert.equal(refused.json.error, 'to_required', label);
    assert.deepEqual(refused.json.allowed, LISTING_STATUSES, `${label} names every status the machine knows`);
  }
  assert.deepEqual(LISTING_STATUSES.slice().sort(), ['applied', 'declined', 'in_review', 'lapsed', 'live', 'rejected', 'target', 'verified']);

  const unchanged = await call(`/api/listings/${aliceListingId}`);
  assert.equal(unchanged.json.listing.status, 'verified', 'no 400 moved the listing');
});

test('status: one legal move at a time, each 200 and persisted', async () => {
  // Backwards is legal here and is the reason `target` is a real stage: a re-check has not
  // happened, so the listing is not standing on a fresh verification. Then forward to live.
  const walk = ['target', 'verified', 'applied', 'in_review', 'live'];
  for (const to of walk) {
    const moved = await call(`/api/listings/${aliceListingId}/status`, { method: 'POST', body: { to } });
    assert.equal(moved.status, 200, `${to}: ${JSON.stringify(moved.json)}`);
    assert.equal(moved.json.listing.status, to);
    assert.equal(moved.json.listing.id, aliceListingId, 'the 200 carries the listing itself');
    const reread = await call(`/api/listings/${aliceListingId}`);
    assert.equal(reread.json.listing.status, to, `${to} survives a re-read`);
  }

  const detail = await engine.detail(aliceListingId);
  const changes = detail.events.filter((event) => event.type === 'status_changed');
  assert.deepEqual(
    changes.map((event) => `${event.data.from}→${event.data.to}`),
    ['verified→target', 'target→verified', 'verified→applied', 'applied→in_review', 'in_review→live'],
    'every move is one feed event, in order',
  );
  assert.ok(changes.every((event) => event.actor === 'token:owner-alice'), 'the event names the actor who moved it');
});

test('status: an illegal move is a 409 whose allowed set is the kernel’s own table', async () => {
  const refused = await call(`/api/listings/${aliceListingId}/status`, { method: 'POST', body: { to: 'applied' } });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, 'illegal_transition');
  assert.equal(refused.json.from, 'live', 'the answer says where the listing is');
  assert.equal(refused.json.to, 'applied', 'and where it was asked to go');
  assert.deepEqual(refused.json.allowed, ALLOWED_TRANSITIONS.live, 'the allowed set is the kernel’s, not a copy');
  assert.deepEqual(refused.json.allowed.slice().sort(), ['in_review', 'lapsed']);
  assert.match(refused.json.message, /illegal transition live → applied; allowed: /);
  assert.deepEqual(Object.keys(refused.json).sort(), ['allowed', 'error', 'from', 'message', 'to'], 'the body shape a host re-renders');

  // The set is not decorative: `to` is refused by the same function, every word in `allowed` is not.
  assert.equal(canTransition('live', 'applied').ok, false);
  for (const word of refused.json.allowed) {
    assert.equal(canTransition('live', word).ok, true, `${word} is offered but the kernel refuses it`);
  }

  const unchanged = await call(`/api/listings/${aliceListingId}`);
  assert.equal(unchanged.json.listing.status, 'live', 'a refused move changed nothing');
});

test('status: a no-op is refused with a reason, not accepted silently', async () => {
  const noop = await call(`/api/listings/${aliceListingId}/status`, { method: 'POST', body: { to: 'live' } });
  assert.equal(noop.status, 409);
  assert.equal(noop.json.message, 'already live');
  assert.deepEqual(noop.json.allowed, ALLOWED_TRANSITIONS.live);
});

test('status: the door is POST-only, and the document advertises the words the kernel takes', async () => {
  const wrong = await call(`/api/listings/${aliceListingId}/status`);
  assert.equal(wrong.status, 405);
  assert.equal(wrong.json.error, 'method_not_allowed');

  const doc = await call('/openapi.json', { headers: {} });
  const operation = doc.json.paths['/api/listings/{id}/status'].post;
  assert.deepEqual(operation.requestBody.content['application/json'].schema.properties.to.enum, LISTING_STATUSES);
  for (const code of ['400', '401', '404', '409']) {
    assert.ok(operation.responses[code], `the document declares ${code}`);
  }

  // The MCP surface advertises the same words: one vocabulary, or a client validates against a copy.
  const listTool = toolDefinitions().find((tool) => tool.name === 'list_listings');
  assert.deepEqual(listTool.inputSchema.properties.status.enum, LISTING_STATUSES);
});
