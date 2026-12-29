import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, PresenceEngine, startServer, ALLOWED_TRANSITIONS } from '../dist/index.js';
import { PAGE_V1, PAGE_V2, fakeFetcher } from './helpers/fixtures.mjs';

/**
 * The document is the kernel's contract for every non-TypeScript client: a generated SDK, a Scalar
 * page, a host's `surface.api-routes-served` probe. So it is checked against the door that answers,
 * not against a hand-kept list of names:
 *
 *   - every operation declares the 401 it always answers (a client generated from a document that
 *     omits it has no auth-error path at all);
 *   - no status the door answers is missing from the operation's `responses` (a request matrix is
 *     driven and each observed code is looked up);
 *   - every operation the document declares is served (not 404/405);
 *   - `servers` binds to the origin that served the document, at whatever port it was started.
 *
 * Before this file the only document test asserted that five path keys existed by name
 * (`test/rest.test.mjs`), which is exactly what a stale operation passes.
 */

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';
const routes = { [LISTING_URL]: PAGE_V1 };
const fetcher = fakeFetcher(routes);
const store = new MemoryStore();
const engine = new PresenceEngine({ store, fetcher, now: () => new Date('2026-12-10T12:00:00.000Z') });

let server;
let second;
let alice;
let bob;

before(async () => {
  await engine.init();
  // Port 0 twice: the document must follow whichever origin served it, not a constant.
  server = await startServer({ engine, port: 0, tokens: { 'tok-alice': 'owner-alice', 'tok-bob': 'owner-bob' } });
  second = await startServer({ engine, port: 0, tokens: { 'tok-alice': 'owner-alice' } });
  alice = { authorization: 'Bearer tok-alice', 'content-type': 'application/json' };
  bob = { authorization: 'Bearer tok-bob', 'content-type': 'application/json' };
});

after(async () => {
  await server.close();
  await second.close();
});

async function call(path, { method = 'GET', headers = alice, body, base = server } = {}) {
  const response = await fetch(`${base.url}${path}`, {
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

async function document(base = server) {
  const { status, json } = await call('/openapi.json', { headers: {}, base });
  assert.equal(status, 200);
  return json;
}

function operations(doc) {
  const out = [];
  for (const [path, ops] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(ops)) {
      if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
      out.push({ path, method, op });
    }
  }
  return out;
}

function declaredCodes(op) {
  return Object.keys(op.responses ?? {}).map(Number);
}

const TEMPLATE = '{id}';

function concrete(path, id) {
  return path.replace(`{${'id'}}`, id);
}

test('rest document: every operation declares the 401 it always answers', async () => {
  const doc = await document();
  for (const { path, method, op } of operations(doc)) {
    if (path === '/health') continue; // the one public route, and it is declared as such
    const { status } = await call(concrete(path, 'any-id'), { method: method.toUpperCase(), headers: {} });
    assert.equal(status, 401, `${method.toUpperCase()} ${path} with no token is ${status}, expected 401`);
    assert.ok(
      declaredCodes(op).includes(401),
      `${method.toUpperCase()} ${path} answers 401 without a token but does not declare it (declares ${declaredCodes(op).join(', ')})`,
    );
  }
});

test('rest document: no status the door answers is undeclared', async () => {
  const doc = await document();
  const imported = await call('/api/listings', { method: 'POST', body: { url: LISTING_URL } });
  assert.equal(imported.status, 201, imported.text);
  const id = imported.json.listing.id;

  // The listing's own state decides which move is legal; asserting a hardcoded word would pass or
  // fail on an import default rather than on the document.
  const before = await call(`/api/listings/${id}`);
  const state = before.json.listing.status;
  assert.notEqual(state, 'live', 'an imported listing is not live, so the 409 row below is a refusal');
  const legal = ALLOWED_TRANSITIONS[state][0];

  const matrix = [
    // [path, method, headers, body, expected status]
    ['/api/listings', 'GET', alice, undefined, 200],
    ['/api/listings', 'GET', {}, undefined, 401],
    ['/api/listings', 'POST', {}, { url: LISTING_URL }, 401],
    ['/api/listings', 'POST', alice, {}, 400],
    ['/api/listings', 'POST', alice, { url: 'not-a-url' }, 400],
    ['/api/listings', 'POST', alice, { url: LISTING_URL }, 201],
    ['/api/listings', 'POST', alice, { url: 'https://nowhere.example.com/unroutable' }, 502],
    ['/api/listings/{id}', 'GET', alice, undefined, 200],
    ['/api/listings/{id}', 'GET', {}, undefined, 401],
    ['/api/listings/{id}', 'GET', bob, undefined, 404],
    ['/api/listings/{id}', 'GET', alice, undefined, 404, 'no-such-id'],
    ['/api/listings/{id}/check', 'POST', {}, undefined, 401],
    ['/api/listings/{id}/check', 'POST', alice, undefined, 200],
    ['/api/listings/{id}/check', 'POST', alice, undefined, 404, 'no-such-id'],
    ['/api/listings/{id}/diff', 'GET', {}, undefined, 401],
    ['/api/listings/{id}/diff', 'GET', alice, undefined, 200],
    ['/api/listings/{id}/diff', 'GET', alice, undefined, 404, 'no-such-id'],
    ['/api/listings/{id}/status', 'POST', {}, { to: 'verified' }, 401],
    ['/api/listings/{id}/status', 'POST', alice, {}, 400],
    ['/api/listings/{id}/status', 'POST', alice, { to: 'not-a-status' }, 400],
    ['/api/listings/{id}/status', 'POST', alice, { to: 'live' }, 409],
    ['/api/listings/{id}/status', 'POST', alice, { to: legal }, 200],
    ['/api/discovery', 'GET', {}, undefined, 401],
    ['/api/discovery', 'GET', alice, undefined, 200],
    ['/health', 'GET', {}, undefined, 200],
  ];

  routes[LISTING_URL] = PAGE_V2; // so the diff has two observations to compare
  for (const [path, method, headers, body, expected, listed = id] of matrix) {
    const target = path.includes(TEMPLATE) ? concrete(path, listed) : path;
    const result = await call(target, { method, headers, body });
    assert.equal(result.status, expected, `${method} ${target} answered ${result.status} (${result.text.slice(0, 160)})`);
    const op = doc.paths[path]?.[method.toLowerCase()];
    assert.ok(op, `${method} ${path} is answered but not in the document`);
    assert.ok(
      declaredCodes(op).includes(expected),
      `${method} ${path} answers ${expected} but declares only ${declaredCodes(op).join(', ')}`,
    );
  }
  // and the one method the document does not offer is a 405, not a 404 (the route exists)
  const wrongMethod = await call(`/api/listings/${id}/diff`, { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
});

test('rest document: every operation it declares is served', async () => {
  const doc = await document();
  const imported = await call('/api/listings', { method: 'POST', body: { url: LISTING_URL } });
  const id = imported.json.listing.id;
  for (const { path, method, op } of operations(doc)) {
    const target = concrete(path, id);
    const needsBody = Boolean(op.requestBody);
    const body = !needsBody
      ? undefined
      : path.endsWith('/status')
        ? { to: 'verified' }
        : { url: LISTING_URL };
    const { status, text } = await call(target, { method: method.toUpperCase(), body });
    assert.notEqual(status, 404, `${method.toUpperCase()} ${path} is declared and answered 404 (${text.slice(0, 120)})`);
    assert.notEqual(status, 405, `${method.toUpperCase()} ${path} is declared and answered 405`);
  }
});

test('rest document: servers names the origin that served the document', async () => {
  for (const base of [server, second]) {
    const doc = await document(base);
    assert.equal(doc.servers.length, 1);
    const [entry] = doc.servers;
    assert.equal(entry.url, '/', 'a constant base URL points at a port the host may not be serving');
    const resolved = new URL(entry.url, `${base.url}/openapi.json`);
    assert.equal(resolved.origin, base.url, `the document resolved to ${resolved.origin}, served from ${base.url}`);
  }
});

test('rest document: the index names the same routes as the document', async () => {
  const doc = await document();
  const index = await call('/', { headers: {} });
  assert.equal(index.status, 200);
  const listed = [...new Set(index.json.endpoints.map((line) => line.split(' ')[1]))].sort();
  assert.deepEqual(listed, Object.keys(doc.paths).sort(), 'GET / endpoints and the document paths disagree');
  const methods = [...index.json.endpoints].sort();
  assert.deepEqual(
    methods,
    operations(doc)
      .map(({ path, method }) => `${method.toUpperCase()} ${path}`)
      .sort(),
    'GET / names an operation the document does not declare, or misses one it does',
  );
});
