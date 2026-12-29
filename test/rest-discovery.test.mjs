import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryStore,
  PresenceEngine,
  openApiDocument,
  startServer,
} from '../dist/index.js';

/**
 * `GET /api/discovery` is the discovery port's only door on the kernel's own REST surface.
 * These tests pin the three things the route can lie about: which owner the provider sees
 * (the token's, never a query parameter), what an unconfigured server answers (the null
 * provider's empty list, named), and what a provider that throws produces (a named failure,
 * never a fake `[]`).
 */
const fetcher = { async fetch() { throw new Error('discovery must force no network'); } };
const engine = new PresenceEngine({ store: new MemoryStore(), fetcher });

let server;
const seen = [];

const stubProvider = {
  name: 'stub-graph',
  async query(input) {
    seen.push(input);
    return [
      { url: 'https://directory.example.com/partners/acme', type: 'partner_directory', reason: 'you may be listed here', verdict: 'listed', confidence: 0.9 },
      { url: 'https://market.example.com/apps/acme', type: 'marketplace', reason: 'you are absent here, so it is claimable', verdict: 'absent', confidence: 0.6 },
    ];
  },
};

const throwingProvider = {
  name: 'broken-graph',
  async query() {
    throw new Error('upstream graph answered 503');
  },
};

let custom;
let broken;

before(async () => {
  await engine.init();
  server = await startServer({
    engine,
    port: 0,
    tokens: { 'tok-alice': 'owner-alice', 'tok-bob': 'owner-bob' },
  });
  custom = await startServer({
    engine,
    port: 0,
    tokens: { 'tok-alice': 'owner-alice', 'tok-bob': 'owner-bob' },
    discovery: stubProvider,
  });
  broken = await startServer({
    engine,
    port: 0,
    tokens: { 'tok-alice': 'owner-alice' },
    discovery: throwingProvider,
  });
});

after(async () => {
  await server.close();
  await custom.close();
  await broken.close();
});

async function call(base, path, { method = 'GET', token = 'tok-alice' } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: token ? { authorization: `Bearer ${token}` } : {},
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

test('discovery: no session is 401, and the provider is never asked', async () => {
  seen.length = 0;
  const result = await call(custom.url, '/api/discovery?company=Acme', { token: null });
  assert.equal(result.status, 401);
  assert.equal(seen.length, 0);
});

test('discovery: an unconfigured server answers the null provider, named, with no candidates', async () => {
  const result = await call(server.url, '/api/discovery?company=Acme');
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { candidates: [], provider: 'null' });
});

test('discovery: the configured provider is asked with the token owner, and its candidates come back intact', async () => {
  seen.length = 0;
  const result = await call(custom.url, '/api/discovery?company=Acme%20Sync&domain=acme.example');
  assert.equal(result.status, 200);
  assert.equal(result.json.provider, 'stub-graph');
  assert.equal(result.json.candidates.length, 2);
  assert.deepEqual(
    result.json.candidates.map((c) => [c.url, c.type, c.verdict, c.confidence]),
    [
      ['https://directory.example.com/partners/acme', 'partner_directory', 'listed', 0.9],
      ['https://market.example.com/apps/acme', 'marketplace', 'absent', 0.6],
    ],
  );
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { ownerId: 'owner-alice', companyName: 'Acme Sync', domain: 'acme.example' });
});

test('discovery: the owner is the bearer token, and a query parameter cannot choose another', async () => {
  seen.length = 0;
  await call(custom.url, '/api/discovery?company=Acme&owner=bob&ownerId=owner-bob', { token: 'tok-alice' });
  await call(custom.url, '/api/discovery?company=Acme', { token: 'tok-bob' });
  assert.deepEqual(
    seen.map((input) => input.ownerId),
    ['owner-alice', 'owner-bob'],
  );
  assert.equal(seen[0].domain, undefined, 'an absent domain is undefined, not an empty string');
});

test('discovery: an empty company is passed through as an empty name, never invented', async () => {
  seen.length = 0;
  const result = await call(custom.url, '/api/discovery');
  assert.equal(result.status, 200);
  assert.deepEqual(seen[0], { ownerId: 'owner-alice', companyName: '' });
});

test('discovery: a provider that throws is 502 discovery_failed, not an empty list', async () => {
  const result = await call(broken.url, '/api/discovery?company=Acme');
  assert.equal(result.status, 502);
  assert.equal(result.json.error, 'discovery_failed');
  assert.equal(result.json.provider, 'broken-graph');
  assert.match(result.json.message, /upstream graph answered 503/);
  assert.equal('candidates' in result.json, false);
});

test('discovery: the route is GET only', async () => {
  const result = await call(server.url, '/api/discovery', { method: 'POST' });
  assert.equal(result.status, 405);
  assert.equal(result.json.error, 'method_not_allowed');
});

test('discovery: a provider without query() fails the start, naming itself', async () => {
  await assert.rejects(
    startServer({ engine, port: 0, discovery: { name: 'half-built' } }),
    /discovery provider half-built does not implement query\(\)/,
  );
});

test('discovery: the served document declares the query parameters and every answer the route gives', async () => {
  const document = openApiDocument();
  const operation = document.paths['/api/discovery'].get;
  assert.deepEqual(
    operation.parameters.map((p) => [p.name, p.in, p.required]),
    [
      ['company', 'query', false],
      ['domain', 'query', false],
    ],
  );
  assert.deepEqual(Object.keys(operation.responses).sort(), ['200', '401', '405', '502']);
  assert.match(operation.responses['502'].description, /discovery_failed/);
  assert.equal(document.paths['/api/discovery'].post, undefined);
});
