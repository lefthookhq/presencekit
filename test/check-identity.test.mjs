/**
 * A pin that starts redirecting is checked against the page it now answers under.
 *
 * A listing's identity is the URL a caller typed, and a page answers under every address in its
 * redirect chain. The check must validate ownership again because redirects can change after import.
 * The fixture reproduces a page that starts redirecting after the listing is pinned:
 *
 *   alice import /old                                → imported  allowed:healthy(100)
 *   (the site now answers /old with 302 → /new)
 *   bob   import /new                                → imported (bob owns that page)
 *   alice check <her listing>                        → checked, drift:L1 P0 M1 C1
 *   alice show  → name "Old page title", facts.title "New page title"
 *               → last observation finalUrl /new, two observations
 *
 * — her check read bob's page, stored his title as her listing's facts and reported his page's
 * content as drift on hers, and no row said whose page it was: two owners holding one page, the
 * shape the import refuses, reopened by the site changing. Now the check refuses it before anything
 * is written — `ListingOwnedError`, `CheckResult.refusal: 'listing_owned'`, REST 409, CLI `refused`
 * and exit 1, MCP tool result error — and records one `note` on the listing's own timeline.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MemoryStore,
  PresenceEngine,
  checkIdentityRefusal,
  createMcpHandler,
  startServer,
} from '../dist/index.js';
import { fakeResponse } from './helpers/fixtures.mjs';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const OLD = 'https://directory.example.com/old';
const NEW = 'https://directory.example.com/new';
const SIBLING = 'https://directory.example.com/sibling';

const page = (title, paragraph) => `<!doctype html>
<html lang="en"><head><title>${title}</title>
<meta name="description" content="${paragraph}" /></head>
<body><h1>${title}</h1><p>${paragraph}</p></body></html>`;

const OLD_PAGE = page('Alice Old Page', 'Alice pinned this page before the site moved it somewhere else entirely today.');
const NEW_PAGE = page('Bob New Page', 'Bob pinned the address the site moved to, and this is the copy he grades.');

/**
 * The site as a port: `/old` answers 200 until `state.moved`, then answers by landing on `/new`.
 * A page that starts redirecting *after* a pin is the whole point — the import cannot see it.
 */
function site() {
  const state = { moved: false };
  const fetcher = {
    calls: [],
    async fetch(request) {
      this.calls.push(request.url);
      if (request.url === OLD) {
        return state.moved
          ? fakeResponse(request.url, NEW_PAGE, 200, { finalUrl: NEW, redirects: [NEW] })
          : fakeResponse(request.url, OLD_PAGE);
      }
      if (request.url === NEW) return fakeResponse(request.url, NEW_PAGE);
      if (request.url === SIBLING) return fakeResponse(request.url, OLD_PAGE);
      throw new Error(`no route for ${request.url}`);
    },
  };
  return { state, fetcher };
}

/** alice pins /old; the site moves; bob pins /new. Returns the shared store and alice's listing. */
async function armed() {
  const { state, fetcher } = site();
  const store = new MemoryStore();
  const clock = { at: '2026-12-13T12:00:00.000Z' };
  const engine = new PresenceEngine({ store, fetcher, now: () => new Date(clock.at) });
  await engine.init();
  const [alice] = await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  state.moved = true;
  clock.at = '2026-12-13T13:00:00.000Z';
  const [bob] = await engine.importUrls([NEW], { ownerId: 'owner-bob' });
  return { engine, store, state, fetcher, alice: alice.listing, bob: bob.listing, clock };
}

// ---------------------------------------------------------------- the sentence

test('checkIdentityRefusal: names both addresses, never the other owner', () => {
  const sentence = checkIdentityRefusal(OLD, NEW);
  assert.match(sentence, /https:\/\/directory\.example\.com\/old now answers at https:\/\/directory\.example\.com\/new/);
  assert.match(sentence, /another owner has pinned/);
  assert.match(sentence, /recorded nothing/);
  assert.doesNotMatch(sentence, /owner-alice|owner-bob/, 'a door never names the other owner');
  assert.equal(sentence, checkIdentityRefusal(OLD, NEW), 'one sentence, not a per-door copy');
});

// ---------------------------------------------------------------- the engine

test('engine: a pin that now answers at another owner’s listing records nothing and says why', async () => {
  const { engine, store, alice, bob } = await armed();
  const before = await store.getListing(alice.id);
  const observationsBefore = (await store.listObservations(alice.id)).length;
  const healthBefore = (await store.latestHealth(alice.id)).length;

  const [result] = await engine.check({ ids: [alice.id], ownerId: 'owner-alice' });

  assert.equal(result.refusal, 'listing_owned', 'the result is marked as an ownership refusal');
  assert.equal(result.error, checkIdentityRefusal(OLD, NEW), 'the kernel’s one sentence');
  assert.equal(result.observation, null, 'nothing was recorded');
  assert.deepEqual(result.health, [], 'no health rows over a page that is not this listing’s');

  const after = await store.getListing(alice.id);
  assert.equal(after.lastCheckedAt, before.lastCheckedAt, 'the listing was not marked checked');
  assert.equal(after.name, 'Alice Old Page', 'bob’s title did not replace hers');
  assert.equal((await store.listObservations(alice.id)).length, observationsBefore, 'no observation appended');
  assert.equal((await store.latestHealth(alice.id)).length, healthBefore, 'no health rows appended');

  const events = await store.listEvents(alice.id);
  assert.deepEqual(events.map((event) => event.type), ['imported', 'note'], 'the refusal is noted, not checked');
  assert.equal(events.at(-1).data.reason, 'listing-owned', 'a class of its own, not a fetch failure');
  assert.equal(events.at(-1).data.error, checkIdentityRefusal(OLD, NEW));

  assert.equal((await store.getListing(bob.id)).name, 'Bob New Page', 'and bob’s row is untouched');
  assert.equal((await store.listObservations(bob.id)).length, 1, 'bob still holds only his own import');
  assert.notEqual(alice.id, bob.id);
});

test('engine: a pin that redirects to a page nobody else owns is a normal check', async () => {
  const { state, fetcher } = site();
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher });
  await engine.init();
  const [alice] = await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  state.moved = true;

  const [result] = await engine.check({ ids: [alice.listing.id], ownerId: 'owner-alice' });

  assert.equal(result.refusal, undefined, 'there is no conflict to report');
  assert.equal(result.error, null);
  assert.ok(result.observation, 'the check recorded an observation');
  assert.equal(result.observation.fetch.finalUrl, NEW, 'from the address the request landed on');
  const stored = await store.getListing(alice.listing.id);
  assert.equal(stored.lastCheckedAt, result.observation.fetchedAt);
});

test('engine: one owner’s own other row for the same page is a duplicate, refused under its own class', async () => {
  // A second row for the same owner is a duplicate. Checking it must preserve the older row.
  const { state, fetcher } = site();
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher });
  await engine.init();
  const [old] = await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  const [fresh] = await engine.importUrls([NEW], { ownerId: 'owner-alice' });
  state.moved = true;

  const [result] = await engine.check({ ids: [old.listing.id], ownerId: 'owner-alice' });

  assert.equal(result.refusal, 'listing_duplicate', 'refused, and under its own class');
  assert.match(result.error, /which is your own listing — one page is one listing/);
  assert.equal(result.observation, null, 'nothing was recorded');
  assert.equal((await store.listObservations(old.listing.id)).length, 1, 'the stale row kept its own history');
  // The row that holds the page is an ordinary listing and checks normally.
  const [sibling] = await engine.check({ ids: [fresh.listing.id], ownerId: 'owner-alice' });
  assert.equal(sibling.refusal, undefined);
  assert.ok(sibling.observation);
});

test('engine: a refused check does not stop the batch it arrived in', async () => {
  const { engine, alice } = await armed();
  const [sibling] = await engine.importUrls([SIBLING], { ownerId: 'owner-alice' });

  const results = await engine.check({ ids: [alice.id, sibling.listing.id], ownerId: 'owner-alice' });

  assert.equal(results.length, 2);
  assert.equal(results[0].refusal, 'listing_owned', 'the conflicted listing is refused');
  assert.equal(results[1].error, null, 'and the rest of the batch is still checked');
  assert.ok(results[1].observation);
});

// ---------------------------------------------------------------- the doors

async function cliFixture() {
  const state = { moved: false };
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no robots here');
      return;
    }
    if (req.url === '/old') {
      if (state.moved) {
        res.writeHead(302, { location: '/new' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(OLD_PAGE);
      return;
    }
    if (req.url === '/new') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(NEW_PAGE);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('missing');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'presencekit-check-identity-'));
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
  return {
    state,
    base,
    store,
    run,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('CLI: a check that lands on another owner’s page prints `refused`, exit 1, and changes nothing', async () => {
  const fixture = await cliFixture();
  const { base, store, run } = fixture;
  try {
    const common = ['--store', store, '--min-interval', '0'];
    assert.equal((await run(['import', `${base}/old`, '--owner', 'alice', ...common])).code, 0);
    fixture.state.moved = true;
    assert.equal((await run(['import', `${base}/new`, '--owner', 'bob', ...common])).code, 0);

    const aliceId = JSON.parse((await run(['list', '--owner', 'alice', '--json', ...common])).out)[0].listing.id;
    const checked = await run(['check', aliceId, '--owner', 'alice', ...common]);

    assert.equal(checked.code, 1, 'a refused check is not a pass');
    assert.match(checked.out, /refused/, checked.out);
    assert.match(checked.out, /now answers at http:\/\/127\.0\.0\.1:\d+\/new, which another owner has pinned/, checked.out);
    assert.match(checked.out, /0 checked, 0 error\(s\), 1 refused/, 'the summary counts it as refused, not as a clean check');

    const show = JSON.parse((await run(['show', aliceId, '--owner', 'alice', '--json', ...common])).out);
    assert.equal(show.listing.name, 'Alice Old Page', 'the name bob’s page carries did not land here');
    assert.equal((show.observations ?? []).length, 1, 'still only the import observation');
    assert.deepEqual((show.events ?? []).map((event) => event.type), ['imported', 'note']);
  } finally {
    await fixture.close();
  }
});

test('REST: a check landing on another owner’s page is 409 listing_owned, and the document declares it', async () => {
  const { engine, alice } = await armed();

  const server = await startServer({ engine, port: 0, tokens: { 'tok-alice': 'owner-alice' } });
  try {
    const response = await fetch(`${server.url}/api/listings/${alice.id}/check`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-alice' },
    });
    const json = await response.json();
    assert.equal(response.status, 409, JSON.stringify(json));
    assert.equal(json.error, 'listing_owned');
    assert.match(json.message, /now answers at https:\/\/directory\.example\.com\/new/);
    assert.doesNotMatch(JSON.stringify(json), /owner-bob/, 'the body never names the other owner');

    const document = await (await fetch(`${server.url}/openapi.json`)).json();
    const responses = document.paths['/api/listings/{id}/check'].post.responses;
    assert.ok(responses['409'], 'the served document declares the 409 the door answers');
    assert.match(responses['409'].description, /listing_owned/);
  } finally {
    await server.close();
  }
});

test('MCP: check_listing answers the ownership sentence as a tool result error, not a fetch failure', async () => {
  const { engine } = await armed();
  // The listing was armed under owner-alice; ask as alice so the row resolves.
  const handler = createMcpHandler({ engine, ownerId: 'owner-alice' });
  const listed = await handler.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'list_listings', arguments: {} },
  });
  const body = JSON.parse(listed.result.content[0].text);
  const id = body.listings[0].id;
  const checked = await handler.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'check_listing', arguments: { listing: id } },
  });

  assert.equal(checked.result.isError, true, 'a refusal is not a success');
  const refusal = JSON.parse(checked.result.content[0].text);
  assert.equal(refusal.refusal, 'listing_owned');
  assert.match(refusal.error, /now answers at/);
  assert.match(checked.result.content[0].text, /now answers at/);
  assert.doesNotMatch(checked.result.content[0].text, /fetch failed/, 'a conflict, not an outage');
});

test('MCP: a failed fetch still reads as a failed fetch — the two classes are not one', async () => {
  const store = new MemoryStore();
  const broken = { async fetch() { throw new Error('getaddrinfo ENOTFOUND directory.example.com'); } };
  const engine = new PresenceEngine({ store, fetcher: broken });
  await engine.init();
  const handler = createMcpHandler({ engine, ownerId: 'owner-alice' });

  const imported = await handler.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'import_listing', arguments: { url: 'https://directory.example.com/partners/acme' } },
  });

  assert.equal(imported.result.isError, true);
  const body = JSON.parse(imported.result.content[0].text);
  assert.match(body.error, /^fetch failed: /, 'the outage keeps its own words');
  assert.equal(body.refusal, undefined, 'and is not dressed up as an ownership conflict');
});
