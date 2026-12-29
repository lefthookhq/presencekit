/**
 * A listing has exactly one owner, and its id is derived from its URL — so a URL already pinned by
 * another owner cannot be imported. Before this unit every door answered such an import with success:
 * measured through REST, owner B's `POST /api/listings` returned **201**, stored nothing of B's, and
 * appended B's observation to A's listing, which B then could not read (`GET` 404, `list` empty).
 * The reads already enforced one owner (404, never 403) and the write did not; these tests pin the
 * write to the same invariant, on the engine (the backstop every door shares) and on each door.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FsStore,
  ListingOwnedError,
  MemoryStore,
  PresenceEngine,
  createMcpHandler,
  listingOwnedRefusal,
  openApiDocument,
  startServer,
} from '../dist/index.js';
import { PAGE_V1, fakeFetcher } from './helpers/fixtures.mjs';

const URL_A = 'https://directory.example.com/partners/acme-sync';
const URL_B = 'https://marketplace.example.com/apps/acme-sync';
const routes = { [URL_A]: PAGE_V1, [URL_B]: PAGE_V1 };

function engineFor(store) {
  const fetcher = fakeFetcher(routes);
  return {
    fetcher,
    engine: new PresenceEngine({ store, fetcher, now: () => new Date('2026-12-11T09:00:00.000Z') }),
  };
}

// ---------------------------------------------------------------- engine, the backstop

test('engine: a second owner importing the same URL is refused, and nothing of theirs is written', async () => {
  const store = new MemoryStore();
  const { engine, fetcher } = engineFor(store);
  await engine.init();
  const [first] = await engine.importUrls([URL_A], { ownerId: 'owner-alice', actor: 'token:alice' });
  assert.equal(first.created, true);
  const fetchesAfterA = fetcher.calls.length;
  const before = await store.getListing(first.listing.id);

  await assert.rejects(
    () => engine.importUrls([URL_A], { ownerId: 'owner-bob', actor: 'token:bob' }),
    (cause) => {
      assert.ok(cause instanceof ListingOwnedError, 'the refusal is the kernel error type, not a bare Error');
      assert.equal(cause.message, listingOwnedRefusal(URL_A));
      return true;
    },
  );
  // Refused before any fetch: the conflict is a fact about the store, not about the page.
  assert.equal(fetcher.calls.length, fetchesAfterA, 'B fetched nothing');
  // And before any write: the row is exactly as A left it, and B wrote no observation into it.
  const after = await store.getListing(first.listing.id);
  assert.deepEqual(after, before, 'the listing row is unchanged by the refused import');
  assert.equal((await store.listObservations(first.listing.id)).length, 1, 'no observation was appended');
  assert.equal((await store.listListings()).length, 1, 'still exactly one listing');
});

test('engine: a batch that contains an owned URL is refused whole, before the fresh URL is imported', async () => {
  const store = new MemoryStore();
  const { engine, fetcher } = engineFor(store);
  await engine.init();
  await engine.importUrls([URL_A], { ownerId: 'owner-alice' });
  const fetches = fetcher.calls.length;

  await assert.rejects(
    () => engine.importUrls([URL_B, URL_A], { ownerId: 'owner-bob' }),
    (cause) => {
      assert.match(cause.message, /^import entry 2 of 2: /, 'the refusal names the entry, like an unpinnable URL');
      return true;
    },
  );
  assert.equal(fetcher.calls.length, fetches, 'nothing in the batch was fetched');
  assert.equal(await store.findListingByUrl(URL_B), null, 'the fresh URL was not half-imported');
});

test('engine: the same owner re-imports its own listing — the refusal is about the owner, not the URL', async () => {
  const store = new MemoryStore();
  const { engine, fetcher } = engineFor(store);
  await engine.init();
  const [first] = await engine.importUrls([URL_A], { ownerId: 'owner-alice' });
  const [second] = await engine.importUrls([URL_A], { ownerId: 'owner-alice' });
  assert.equal(second.created, false);
  assert.equal(second.listing.id, first.listing.id);
  assert.equal(fetcher.calls.length, 2, 'a re-import still checks the page');
  assert.equal((await store.listObservations(first.listing.id)).length, 2);
});

test('engine: the fs store — the default — refuses the second owner without touching the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-owned-'));
  const store = new FsStore(dir);
  const { engine } = engineFor(store);
  await engine.init();
  const [first] = await engine.importUrls([URL_A], { ownerId: 'owner-alice' });
  await store.close();
  const listingsOnDisk = await readFile(join(dir, 'listings.json'), 'utf8');

  const reopened = new FsStore(dir);
  const { engine: second } = engineFor(reopened);
  await second.init();
  await assert.rejects(() => second.importUrls([URL_A], { ownerId: 'owner-bob' }), ListingOwnedError);
  await reopened.close();

  assert.equal(await readFile(join(dir, 'listings.json'), 'utf8'), listingsOnDisk, 'listings.json is byte-identical');
  const observations = await readFile(join(dir, 'observations', `${first.listing.id}.jsonl`), 'utf8');
  assert.equal(observations.trim().split('\n').length, 1, 'the observation log still holds one record');
});

test('the refusal is one line, redacts credentials and never names the other owner', () => {
  const sentence = listingOwnedRefusal(URL_A);
  assert.ok(!sentence.includes('\n'), 'one line');
  assert.ok(sentence.includes(URL_A), 'names the URL');
  assert.ok(!sentence.includes('alice') && !sentence.includes('owner-'), 'never names the other owner');
  const secret = 'https://user:hunter2@directory.example.com/partners/acme-sync';
  assert.ok(!listingOwnedRefusal(secret).includes('hunter2'), 'a credential in the URL is not echoed');
});

// ---------------------------------------------------------------- REST

test('REST: POSTing a URL another owner pinned is 409, and B still sees nothing of A’s', async () => {
  const store = new MemoryStore();
  const { engine } = engineFor(store);
  await engine.init();
  const server = await startServer({ engine, port: 0, tokens: { 'tok-a': 'owner-alice', 'tok-b': 'owner-bob' } });
  const call = async (token, path, method = 'GET', body) => {
    const response = await fetch(`${server.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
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
  };
  try {
    const a = await call('tok-a', '/api/listings', 'POST', { url: URL_A });
    assert.equal(a.status, 201);
    const b = await call('tok-b', '/api/listings', 'POST', { url: URL_A });
    assert.equal(b.status, 409, 'a conflict with the store, not 201 and not a 5xx');
    assert.equal(b.json?.error, 'listing_owned');
    assert.equal(b.json?.message, listingOwnedRefusal(URL_A), 'the kernel’s sentence, not a second opinion');
    assert.equal(b.json?.url, URL_A);
    assert.ok(!b.text.includes('owner-alice'), 'the response never names the other owner');
    // The invariant, observed from both sides: A still holds the row, B cannot see it.
    const id = a.json.listing.id;
    assert.equal((await call('tok-a', `/api/listings/${id}`)).status, 200);
    assert.equal((await call('tok-b', `/api/listings/${id}`)).status, 404);
    assert.deepEqual((await call('tok-b', '/api/listings')).json.listings, []);
    assert.equal((await store.listObservations(id)).length, 1, 'B appended nothing to A’s listing');
  } finally {
    await server.close();
  }
});

test('REST: the served document declares the 409 on the import operation', () => {
  const document = openApiDocument();
  const responses = document.paths['/api/listings'].post.responses;
  assert.ok(responses[409], 'POST /api/listings declares 409');
  assert.match(responses[409].description, /pinned by another owner/);
});

// ---------------------------------------------------------------- MCP

test('MCP: import_listing answers a URL pinned by another owner as a tool result error', async () => {
  const store = new MemoryStore();
  const alice = engineFor(store).engine;
  await alice.init();
  await alice.importUrls([URL_A], { ownerId: 'owner-alice' });
  // One store, two mounts: the MCP server is launched as a different owner over the same data.
  const handler = createMcpHandler({ engine: engineFor(store).engine, ownerId: 'owner-bob' });
  const reply = await handler.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'import_listing', arguments: { url: URL_A } },
  });
  const result = reply.result;
  assert.equal(result.isError, true, 'a refusal is a failed tool call, not a success payload');
  assert.match(result.content[0].text, /already pinned by another owner/);
});

// ---------------------------------------------------------------- CLI

test('CLI: importing as another owner is one line naming whose pin it is, exit 1, no stack', async () => {
  const { spawn } = await import('node:child_process');
  const { createServer } = await import('node:http');
  const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
  const dir = await mkdtemp(join(tmpdir(), 'presencekit-cli-owned-'));
  // The CLI is a child process and the fixture is this one: awaiting the child (never spawnSync)
  // is what lets the fixture answer — a synchronous child blocks this event loop and every fetch
  // times out, which is a fact about the harness, not the kernel.
  const fixture = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('none');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE_V1);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${fixture.address().port}/partners/acme-sync`;
  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn('node', [CLI, ...args, '--store', `fs:${dir}`, '--min-interval', '0']);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  try {
    const first = await run(['import', url, '--owner', 'owner-alice']);
    assert.equal(first.status, 0, first.stderr);
    const second = await run(['import', url, '--owner', 'owner-bob']);
    assert.equal(second.status, 1, 'refused by the store: exit 1 (a refused transition is the same shape)');
    assert.equal(second.stdout, '', 'nothing is printed as if it were imported');
    const lines = second.stderr.trim().split('\n');
    assert.equal(lines.length, 1, 'one line, not a stack trace');
    assert.match(lines[0], /already pinned by another owner/);
    assert.match(lines[0], /this store pins it as owner "owner-alice"/, 'the CLI can say whose pin it is');
    // The store is unchanged: the second owner's refusal did not append an observation.
    const listing = JSON.parse(await readFile(join(dir, 'listings.json'), 'utf8'));
    const id = Object.keys(listing)[0];
    const observations = await readFile(join(dir, 'observations', `${id}.jsonl`), 'utf8');
    assert.equal(observations.trim().split('\n').length, 1, 'one observation, not two');
  } finally {
    await new Promise((resolve) => fixture.close(resolve));
  }
});
