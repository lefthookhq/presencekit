/**
 * Import treats redirect aliases as one page. This suite checks same-owner reuse, refusal when an
 * address belongs to another owner, and the evidence reported for a redirect chain.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ListingOwnedError,
  MemoryStore,
  PresenceEngine,
  answeredAddresses,
  listingOwnedRefusal,
  startServer,
} from '../dist/index.js';
import { PAGE_V1, fakeFetcher, fakeResponse } from './helpers/fixtures.mjs';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
const HTTPS_URL = 'https://directory.example.com/partners/acme-sync';
const HTTP_URL = 'http://directory.example.com/partners/acme-sync';

/** A fixture where `http://…/partners/acme-sync` answers by landing on its https spelling. */
function redirectingFetcher() {
  return fakeFetcher({
    [HTTP_URL]: (request) =>
      fakeResponse(request.url, PAGE_V1, 200, { finalUrl: HTTPS_URL, redirects: [HTTPS_URL] }),
    [HTTPS_URL]: PAGE_V1,
  });
}

// ---------------------------------------------------------------- the pure rule

test('answeredAddresses: the pin is excluded, every hop and the landing URL are not', () => {
  const observation = (fetch) => ({ url: HTTP_URL, fetch });
  assert.deepEqual(answeredAddresses(observation(undefined)), [], 'no fetch detail: nothing learned');
  assert.deepEqual(
    answeredAddresses(observation({ finalUrl: HTTP_URL, redirects: [] })),
    [],
    'a request that did not move learned no second address',
  );
  assert.deepEqual(
    answeredAddresses(observation({ finalUrl: HTTPS_URL, redirects: [HTTPS_URL] })),
    [HTTPS_URL],
    'the landing URL arrives once, however many times the chain names it',
  );
  assert.deepEqual(
    answeredAddresses(observation({ finalUrl: 'https://directory.example.com/a/', redirects: ['https://directory.example.com/b', 'https://directory.example.com/a/'] })),
    ['https://directory.example.com/b', 'https://directory.example.com/a'],
    'hops in walk order, then the landing URL, each as a link identity',
  );
  assert.deepEqual(
    answeredAddresses({ url: HTTP_URL, fetch: { finalUrl: 'https://directory.example.com/partners/acme-sync/', redirects: ['https://www.directory.example.com/partners/acme-sync'] } }),
    ['https://directory.example.com/partners/acme-sync'],
    'identities, not spellings: a trailing slash or www is the address it already knew',
  );
});

// ---------------------------------------------------------------- the engine

test('engine: the second spelling of one page is the same listing, not a second one', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: redirectingFetcher(), now: () => new Date('2026-12-13T12:00:00.000Z') });
  await engine.init();
  const [first] = await engine.importUrls([HTTPS_URL], { ownerId: 'owner-alice' });
  assert.equal(first.created, true);
  assert.equal(first.listing.url, HTTPS_URL, 'the pin keeps the URL that was typed');

  const [second] = await engine.importUrls([HTTP_URL], { ownerId: 'owner-alice' });

  assert.equal(second.created, false, 'the page was already pinned — nothing new was created');
  assert.equal(second.listing.id, first.listing.id, 'one page, one id');
  const listings = await store.listListings();
  assert.equal(listings.length, 1, 'one row, not two');
  assert.equal(listings[0].url, HTTPS_URL, 'and its URL is still the one the first caller pinned');

  const observations = await store.listObservations(first.listing.id);
  assert.equal(observations.length, 2, 'the second import is a check of that listing');
  assert.equal(observations[1].listingId, first.listing.id, 'the observation was filed against the page, not the spelling');
  const events = await store.listEvents(first.listing.id);
  assert.deepEqual(events.map((event) => event.type), ['imported', 'checked'], 'not a second `imported`');
});

test('engine: one batch naming both spellings still leaves one listing', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: redirectingFetcher() });
  await engine.init();
  const results = await engine.importUrls([HTTPS_URL, HTTP_URL], { ownerId: 'owner-alice' });
  assert.deepEqual(results.map((result) => result.created), [true, false]);
  assert.equal(results[0].listing.id, results[1].listing.id);
  assert.equal((await store.listListings()).length, 1);
});

test('engine: a redirecting pin with nothing pinned there is a new listing, not a fold', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: redirectingFetcher() });
  await engine.init();
  const [imported] = await engine.importUrls([HTTP_URL], { ownerId: 'owner-alice' });
  assert.equal(imported.created, true);
  assert.equal(imported.listing.url, HTTP_URL);
  assert.equal((await store.listListings()).length, 1);
});

test('engine: another owner cannot pin the same page through the other spelling', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: redirectingFetcher() });
  await engine.init();
  const [alice] = await engine.importUrls([HTTPS_URL], { ownerId: 'owner-alice' });
  const before = await store.getListing(alice.listing.id);

  await assert.rejects(
    () => engine.importUrls([HTTP_URL], { ownerId: 'owner-bob' }),
    (cause) => {
      assert.ok(cause instanceof ListingOwnedError, 'the kernel error type, not a bare Error');
      assert.equal(cause.message, listingOwnedRefusal(HTTPS_URL), 'the sentence names the URL that is pinned');
      return true;
    },
  );

  assert.deepEqual(await store.getListing(alice.listing.id), before, 'alice’s row is untouched');
  assert.equal((await store.listObservations(alice.listing.id)).length, 1, 'bob appended no observation to it');
  assert.equal((await store.listListings()).length, 1, 'bob stored no row of his own');
  assert.equal(await store.findListingByUrl(HTTP_URL), null);
});

test('engine: an explicit type on the other spelling corrects the one listing it folds into', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: redirectingFetcher() });
  await engine.init();
  const [first] = await engine.importUrls([HTTPS_URL], { ownerId: 'owner-alice', type: 'partner_directory' });
  const [second] = await engine.importUrls([HTTP_URL], { ownerId: 'owner-alice', type: 'review_site' });
  assert.equal(second.listing.id, first.listing.id);
  assert.equal((await store.getListing(first.listing.id)).type, 'review_site', 'the documented override still applies');
});

// ---------------------------------------------------------------- the doors

test('CLI: importing the two spellings prints one row, and another owner is refused', async () => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/partners') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_V1);
      return;
    }
    if (req.url === '/go') {
      res.writeHead(302, { location: '/partners' });
      res.end();
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('no robots here');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'presencekit-redirect-id-'));
  const store = `fs:${join(dir, 'store')}`;

  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, NODE_NO_WARNINGS: '1' } });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (err += chunk));
      child.on('close', (code) => resolve({ code, out, err }));
    });

  try {
    const first = await run(['import', `${base}/partners`, '--store', store, '--owner', 'alice', '--min-interval', '0']);
    assert.equal(first.code, 0, first.err);
    const second = await run(['import', `${base}/go`, '--store', store, '--owner', 'alice', '--min-interval', '0']);
    assert.equal(second.code, 0, second.err);
    assert.match(second.out, /updated/, 'the second spelling is a check of the pin, not an import');
    assert.match(second.out, new RegExp(`${base}/partners`, 'u'), 'and it names the URL that is pinned');

    const listed = await run(['list', '--store', store, '--owner', 'alice', '--json']);
    assert.equal(JSON.parse(listed.out).length, 1, 'one listing for one page');

    const bob = await run(['import', `${base}/go`, '--store', store, '--owner', 'bob', '--min-interval', '0']);
    assert.equal(bob.code, 1, 'another owner is refused');
    assert.match(bob.err, /is already pinned by another owner/, bob.err);
    const bobList = await run(['list', '--store', store, '--owner', 'bob', '--json']);
    assert.deepEqual(JSON.parse(bobList.out), [], 'and stores nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
    void hits;
  }
});

test('REST: the other spelling of a pinned page is the same 409 as the pinned URL', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: redirectingFetcher() });
  await engine.init();
  const server = await startServer({ engine, port: 0, tokens: { 'tok-alice': 'owner-alice', 'tok-bob': 'owner-bob' } });
  const call = async (token, url) => {
    const response = await fetch(`${server.url}/api/listings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  try {
    const first = await call('tok-alice', HTTPS_URL);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const bob = await call('tok-bob', HTTP_URL);
    assert.equal(bob.status, 409, JSON.stringify(bob.json));
    assert.equal(bob.json.error, 'listing_owned');
    assert.match(bob.json.message, /is already pinned by another owner/);
    assert.equal((await store.listListings()).length, 1);
    assert.deepEqual(await store.listListings({ ownerId: 'owner-bob' }), [], 'bob has no row');
  } finally {
    await server.close();
  }
});
