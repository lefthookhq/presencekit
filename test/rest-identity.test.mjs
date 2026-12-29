import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryStore,
  PresenceEngine,
  startServer,
  tokenIdentityProvider,
} from '../dist/index.js';
import { PAGE_V1, fakeFetcher } from './helpers/fixtures.mjs';

/**
 * Identity is a port, and the kernel's own REST surface is one of its doors. The README and the
 * `tokenIdentityProvider` docstring both promise that "a host with real sessions supplies its own
 * provider instead of static tokens" — these tests pin that promise: the provider decides the
 * owner, the bearer token is only the actor handed to it, and a start that could not honour an
 * identity fails at boot instead of serving 401s that look like bad credentials.
 */
const LISTING_URL = 'https://directory.example.com/partners/acme-identity';
const fetcher = fakeFetcher({ [LISTING_URL]: PAGE_V1 });
const store = new MemoryStore();
const engine = new PresenceEngine({ store, fetcher, now: () => new Date('2026-12-10T12:00:00.000Z') });

const asked = [];
const sessionProvider = {
  name: 'session-as',
  async ownerFrom(actor) {
    asked.push(actor);
    return actor === 'session-abc' ? { ownerId: 'owner-alice', actorId: 'user:1' } : null;
  },
};

const throwingProvider = {
  name: 'flaky-as',
  async ownerFrom() {
    throw new Error('the session store is down');
  },
};

let server;

before(async () => {
  await engine.init();
  server = await startServer({ engine, port: 0, identity: sessionProvider });
});

after(async () => {
  await server.close();
});

async function call(path, { method = 'GET', token = 'session-abc', body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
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

test('identity: a host-supplied provider decides the owner', async () => {
  const before = asked.length;
  const list = await call('/api/listings');
  assert.equal(list.status, 200, JSON.stringify(list.json));
  assert.deepEqual(asked.slice(before), ['session-abc'], 'the provider is asked with the bearer token, verbatim');
});

test('identity: the provider actorId is the actor on the events it causes', async () => {
  const imported = await call('/api/listings', { method: 'POST', body: { url: LISTING_URL } });
  assert.equal(imported.status, 201, JSON.stringify(imported.json));
  const id = imported.json.listing.id;
  const detail = await engine.detail(id);
  assert.ok(detail.events.length > 0, 'the import recorded an event');
  assert.deepEqual(
    [...new Set(detail.events.map((event) => event.actor))],
    ['user:1'],
    'every event names the actor the identity provider returned',
  );
});

test('identity: an actor the provider does not know is 401, and nothing is served', async () => {
  const before = asked.length;
  const denied = await call('/api/listings', { token: 'not-a-session' });
  assert.equal(denied.status, 401);
  assert.match(denied.json.message, /bearer token/i);
  assert.deepEqual(asked.slice(before), ['not-a-session'], 'the provider was asked, and said no');

  const anonymous = await call('/api/listings', { token: null });
  assert.equal(anonymous.status, 401);
  assert.equal(asked.at(-1), null, 'no header is an actor the provider must answer for');
});

test('identity: another owner seen through the provider is 404, never 403', async () => {
  const other = {
    name: 'other-as',
    async ownerFrom() {
      return { ownerId: 'owner-bob', actorId: 'user:2' };
    },
  };
  const bobServer = await startServer({ engine, port: 0, identity: other });
  try {
    const list = await fetch(`${bobServer.url}/api/listings`, { headers: { authorization: 'Bearer x' } });
    const body = await list.json();
    assert.equal(list.status, 200);
    assert.equal(body.listings.length, 0, 'bob sees none of alice\'s rows');
    const one = await fetch(`${bobServer.url}/api/listings/${(await engine.list({ ownerId: 'owner-alice' }))[0].listing.id}`, {
      headers: { authorization: 'Bearer x' },
    });
    assert.equal(one.status, 404);
  } finally {
    await bobServer.close();
  }
});

test('identity: a provider that forgets ownerFrom fails the start, named', async () => {
  await assert.rejects(
    () => startServer({ engine, port: 0, identity: { name: 'half-built' } }),
    /identity provider half-built does not implement ownerFrom\(actor\)/,
  );
});

test('identity: a start that receives both a token map and a provider is refused', async () => {
  await assert.rejects(
    () => startServer({ engine, port: 0, identity: sessionProvider, tokens: { 'tok-alice': 'owner-alice' } }),
    /identity and tokens/,
  );
});

test('identity: an empty token map beside a provider is not a conflict', async () => {
  const both = await startServer({ engine, port: 0, identity: sessionProvider, tokens: {} });
  try {
    const list = await fetch(`${both.url}/api/listings`, { headers: { authorization: 'Bearer session-abc' } });
    assert.equal(list.status, 200);
  } finally {
    await both.close();
  }
});

test('identity: a provider that throws is a 500, never a 401', async () => {
  const broken = await startServer({ engine, port: 0, identity: throwingProvider });
  try {
    const response = await fetch(`${broken.url}/api/listings`, { headers: { authorization: 'Bearer session-abc' } });
    const body = await response.json();
    assert.equal(response.status, 500, 'an outage must not look like a bad credential');
    assert.equal(body.error, 'internal_error');
    assert.match(body.message, /session store is down/);
  } finally {
    await broken.close();
  }
});

test('identity: with no provider and no tokens, nothing is accepted', async () => {
  const bare = await startServer({ engine, port: 0 });
  try {
    const response = await fetch(`${bare.url}/api/listings`, { headers: { authorization: 'Bearer tok-alice' } });
    assert.equal(response.status, 401);
  } finally {
    await bare.close();
  }
  assert.equal(await tokenIdentityProvider({}).ownerFrom('tok-alice'), null, 'the default is the static-token provider over an empty map');
});

test('identity: the served document says identity is a port a host supplies', async () => {
  const { json } = await call('/openapi.json', { token: null });
  assert.match(json.info.description, /IdentityProvider/);
  assert.match(json.info.description, /startServer\(\{ identity \}\)/);
});
