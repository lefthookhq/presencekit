/**
 * One page held twice by the same owner is refused at check time, under its own class.
 *
 * The ownership check refuses a check whose page now answers at **another owner's**
 * listing, and deliberately left the same-owner case alone ("one owner holding two rows is their
 * data"). That left the same substitution with nobody else involved. Measured on the built CLI over
 * an `fs:` store against a real fixture:
 *
 *   alice import /old                               → imported  allowed:healthy(100)
 *   (the site now answers /old with 302 → /new)
 *   alice import /new   ← pin the newly served address ("pin this
 *                         listing at the address the site now serves"); /new is unpinned, so it is a
 *                         new row, not a fold — the store now holds two rows for one page
 *   alice check <her /old listing>                  → exit 0, checked, drift:L1 P0 M2 C1
 *   alice show <old> → facts.title "Alice New Page", last finalUrl /new, events [imported, checked, drift]
 *
 * — the stale row's facts became the other row's page, and the page substitution was reported as a
 * page *change* on a row with no page of its own, while every door said "checked". Now the check is
 * refused before anything is written: `ListingDuplicateError`, `CheckResult.refusal:
 * 'listing_duplicate'` (its own class — no ownership line was crossed), REST 409 `listing_duplicate`
 * (the document declares it), CLI `refused` + exit 1, MCP a tool result error carrying the sentence.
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
  checkDuplicateRefusal,
  checkIdentityRefusal,
  createMcpHandler,
  startServer,
} from '../dist/index.js';
import { fakeResponse } from './helpers/fixtures.mjs';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const OLD = 'https://directory.example.com/old';
const NEW = 'https://directory.example.com/new';
const OWNED_BY_BOB = 'https://directory.example.com/elsewhere';

const page = (title, paragraph) => `<!doctype html>
<html lang="en"><head><title>${title}</title>
<meta name="description" content="${paragraph}" /></head>
<body><h1>${title}</h1><p>${paragraph}</p></body></html>`;

const OLD_PAGE = page('Alice Old Page', 'Alice pinned this page before the site moved it somewhere else entirely today.');
const NEW_PAGE = page('Alice New Page', 'The address the site moved to, pinned by the same person after the move.');

/** `/old` answers 200 until `state.moved`, then answers by landing on `/new`; `/elsewhere` is bob's. */
function site() {
  const state = { moved: false };
  const fetcher = {
    async fetch(request) {
      if (request.url === OLD) {
        return state.moved
          ? fakeResponse(request.url, OLD_PAGE, 200, { finalUrl: NEW, redirects: [NEW] })
          : fakeResponse(request.url, OLD_PAGE);
      }
      if (request.url === NEW) return fakeResponse(request.url, NEW_PAGE);
      if (request.url === OWNED_BY_BOB) return fakeResponse(request.url, OLD_PAGE);
      throw new Error(`no route for ${request.url}`);
    },
  };
  return { state, fetcher };
}

/** alice pins /old; the site moves; she pins the address the site now serves — the duplicate shape. */
async function armed() {
  const { state, fetcher } = site();
  const store = new MemoryStore();
  const clock = { at: '2026-12-13T12:00:00.000Z' };
  const engine = new PresenceEngine({ store, fetcher, now: () => new Date(clock.at) });
  await engine.init();
  const [old] = await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  state.moved = true;
  clock.at = '2026-12-13T13:00:00.000Z';
  const [fresh] = await engine.importUrls([NEW], { ownerId: 'owner-alice' });
  return { engine, store, state, fetcher, old: old.listing, fresh: fresh.listing, clock };
}

// ---------------------------------------------------------------- the sentence

test('checkDuplicateRefusal: names both addresses, says whose page it is, and never an owner id', () => {
  const sentence = checkDuplicateRefusal(OLD, NEW);
  assert.match(sentence, /https:\/\/directory\.example\.com\/old now answers at https:\/\/directory\.example\.com\/new/);
  assert.match(sentence, /which is your own listing/);
  assert.match(sentence, /one page is one listing/);
  assert.match(sentence, /recorded nothing/);
  assert.doesNotMatch(sentence, /owner-alice|owner-bob/, 'the sentence never names an owner id');
  assert.equal(sentence, checkDuplicateRefusal(OLD, NEW), 'one sentence, not a per-door copy');
  assert.notEqual(sentence, checkIdentityRefusal(OLD, NEW), 'the two classes do not share a sentence');
});

// ---------------------------------------------------------------- the engine

test('engine: the stale row is refused, records nothing, and leaves the other row alone', async () => {
  const { engine, store, old, fresh } = await armed();
  const before = await store.getListing(old.id);
  const observationsBefore = (await store.listObservations(old.id)).length;
  const healthBefore = (await store.latestHealth(old.id)).length;

  const [result] = await engine.check({ ids: [old.id], ownerId: 'owner-alice' });

  assert.equal(result.refusal, 'listing_duplicate', 'its own class, not an ownership conflict');
  assert.equal(result.error, checkDuplicateRefusal(OLD, NEW), 'the kernel’s one sentence');
  assert.equal(result.observation, null, 'nothing was recorded');
  assert.deepEqual(result.health, [], 'no health rows over the other row’s page');
  assert.equal(result.drift, null, 'and no drift invented from a page substitution');

  const after = await store.getListing(old.id);
  assert.equal(after.lastCheckedAt, before.lastCheckedAt, 'the listing was not marked checked');
  assert.equal(after.name, 'Alice Old Page', 'the other row’s page did not rename it');
  assert.equal((await store.listObservations(old.id)).length, observationsBefore, 'no observation appended');
  assert.equal((await store.latestHealth(old.id)).length, healthBefore, 'no health rows appended');
  // `facts` live on the observation; what a reader calls "the listing's facts" is its latest one —
  // and it is still the page alice pinned, not the one the other row holds.
  const latest = await store.latestObservation(old.id);
  assert.equal(latest.facts.title, 'Alice Old Page', 'the stale row still describes its own page');

  const events = await store.listEvents(old.id);
  assert.deepEqual(events.map((event) => event.type), ['imported', 'note'], 'noted, not checked');
  assert.equal(events.at(-1).data.reason, 'listing-duplicate', 'a class of its own, not a fetch failure');
  assert.equal(events.at(-1).data.error, checkDuplicateRefusal(OLD, NEW));

  assert.equal((await store.getListing(fresh.id)).ownerId, 'owner-alice');
  assert.equal((await store.listObservations(fresh.id)).length, 1, 'the row that holds the page is untouched');
});

test('engine: the row that holds the page is an ordinary listing and checks normally', async () => {
  const { engine, fresh } = await armed();
  const [result] = await engine.check({ ids: [fresh.id], ownerId: 'owner-alice' });
  assert.equal(result.refusal, undefined);
  assert.equal(result.error, null);
  assert.ok(result.observation);
});

test('engine: another owner’s page is still `listing_owned`, not a duplicate', async () => {
  const { state, fetcher } = site();
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher });
  await engine.init();
  const [alice] = await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  // The site now answers /old at /elsewhere, which bob pinned.
  const redirected = {
    async fetch(request) {
      if (request.url === OWNED_BY_BOB) return fakeResponse(request.url, NEW_PAGE);
      throw new Error(`no route for ${request.url}`);
    },
  };
  const bobEngine = new PresenceEngine({ store, fetcher: redirected });
  await bobEngine.init();
  await bobEngine.importUrls([OWNED_BY_BOB], { ownerId: 'owner-bob' });
  const aliceMoved = new PresenceEngine({
    store,
    fetcher: {
      async fetch(request) {
        return request.url === OLD
          ? fakeResponse(request.url, OLD_PAGE, 200, { finalUrl: OWNED_BY_BOB, redirects: [OWNED_BY_BOB] })
          : redirected.fetch(request);
      },
    },
  });
  await aliceMoved.init();
  state.moved = true;

  const [result] = await aliceMoved.check({ ids: [alice.listing.id], ownerId: 'owner-alice' });
  assert.equal(result.refusal, 'listing_owned', 'a different owner outranks a duplicate');
  assert.equal(result.error, checkIdentityRefusal(OLD, OWNED_BY_BOB));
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
  const dir = mkdtempSync(join(tmpdir(), 'presencekit-check-duplicate-'));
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

test('CLI: a check that lands on your own other row prints `refused`, exit 1, and changes nothing', async () => {
  const fixture = await cliFixture();
  const { base, store, run } = fixture;
  try {
    const common = ['--store', store, '--min-interval', '0'];
    assert.equal((await run(['import', `${base}/old`, '--owner', 'alice', ...common])).code, 0);
    fixture.state.moved = true;
    // Pin the address the site now serves.
    assert.equal((await run(['import', `${base}/new`, '--owner', 'alice', ...common])).code, 0);

    const rows = JSON.parse((await run(['list', '--owner', 'alice', '--json', ...common])).out);
    assert.equal(rows.length, 2, 'two rows for one page — the state the check has to answer honestly');
    const oldId = rows.find((row) => row.listing.url.endsWith('/old')).listing.id;

    const checked = await run(['check', oldId, '--owner', 'alice', ...common]);
    assert.equal(checked.code, 1, 'a refused check is not a pass');
    assert.match(checked.out, /refused/, checked.out);
    assert.match(checked.out, /which is your own listing — one page is one listing/, checked.out);
    assert.match(checked.out, /0 checked, 0 error\(s\), 1 refused/, 'counted apart from a clean check');

    const show = JSON.parse((await run(['show', oldId, '--owner', 'alice', '--json', ...common])).out);
    assert.equal(show.listing.name, 'Alice Old Page', 'the other row’s page did not land here');
    assert.equal((show.observations ?? []).length, 1, 'still only the import observation');
    assert.equal((show.observations ?? [])[0].facts.title, 'Alice Old Page');
    assert.deepEqual((show.events ?? []).map((event) => event.type), ['imported', 'note']);
  } finally {
    await fixture.close();
  }
});

test('REST: a check landing on your own other row is 409 listing_duplicate, and the document declares it', async () => {
  const { engine, old } = await armed();
  const server = await startServer({ engine, port: 0, tokens: { 'tok-alice': 'owner-alice' } });
  try {
    const response = await fetch(`${server.url}/api/listings/${old.id}/check`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-alice' },
    });
    const json = await response.json();
    assert.equal(response.status, 409, JSON.stringify(json));
    assert.equal(json.error, 'listing_duplicate');
    assert.match(json.message, /which is your own listing/);
    assert.doesNotMatch(JSON.stringify(json), /owner-alice/, 'the body never names an owner id');

    const document = await (await fetch(`${server.url}/openapi.json`)).json();
    const responses = document.paths['/api/listings/{id}/check'].post.responses;
    assert.ok(responses['409'], 'the served document declares the 409 the door answers');
    assert.match(responses['409'].description, /listing_duplicate/);
  } finally {
    await server.close();
  }
});

test('MCP: check_listing answers the duplicate sentence as a tool result error, not a fetch failure', async () => {
  const { engine } = await armed();
  const handler = createMcpHandler({ engine, ownerId: 'owner-alice' });
  const listed = await handler.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'list_listings', arguments: {} },
  });
  const body = JSON.parse(listed.result.content[0].text);
  const stale = body.listings.find((listing) => listing.url === OLD);
  const checked = await handler.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'check_listing', arguments: { listing: stale.id } },
  });

  assert.equal(checked.result.isError, true, 'a refusal is not a success');
  const refusal = JSON.parse(checked.result.content[0].text);
  assert.equal(refusal.refusal, 'listing_duplicate');
  assert.match(refusal.error, /which is your own listing/);
  assert.match(checked.result.content[0].text, /one page is one listing/);
  assert.doesNotMatch(checked.result.content[0].text, /fetch failed/, 'a conflict, not an outage');
});
