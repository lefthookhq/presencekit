/**
 * The import door, not the check door: re-importing a pin whose page the site now answers from a
 * row that already holds it.
 *
 * Re-import applies the same ownership and duplicate checks as a recheck, including when the
 * original address is already pinned.
 * Measured on the built CLI over an `fs:` store against a real fixture (`/old` answers 200, then
 * `302 → /new`):
 *
 *   alice import /old                      → imported
 *   alice import /new                      → created
 *   alice import /old                      → **updated, error null**
 *   alice show <old> → observations 2, the latest `facts.title "Alice New Page"`, finalUrl /new
 *
 * and with bob holding `/new` instead: alice's re-import of `/old` stored **bob's page** in her row,
 * `updated`, `error: null` — the ownership conflict walked around, because `existing` is hers. Now
 * `importOne` asks the question the check asks, before anything is written: another owner's row →
 * `ListingOwnedError` + `importMovedRefusal`, this owner's own other row → `ListingDuplicateError` +
 * `importDuplicateRefusal`; REST 409 `listing_owned` / `listing_duplicate` (the document declares
 * both), CLI one line + exit 1, MCP a tool result error. A move to an address nobody holds, and a
 * page that never moved, are ordinary re-imports.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ListingDuplicateError,
  ListingOwnedError,
  MemoryStore,
  PresenceEngine,
  checkDuplicateRefusal,
  checkIdentityRefusal,
  createMcpHandler,
  importDuplicateRefusal,
  importMovedRefusal,
  startServer,
} from '../dist/index.js';
import { fakeResponse } from './helpers/fixtures.mjs';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const OLD = 'https://directory.example.com/old';
const NEW = 'https://directory.example.com/new';

const page = (title, paragraph) => `<!doctype html>
<html lang="en"><head><title>${title}</title>
<meta name="description" content="${paragraph}" /></head>
<body><h1>${title}</h1><p>${paragraph}</p></body></html>`;

const OLD_PAGE = page('Alice Old Page', 'Alice pinned this page before the site moved it somewhere else entirely today.');
const NEW_PAGE = page('Alice New Page', 'The address the site moved to, pinned by the same person after the move.');

/** `/old` answers 200 until `state.moved`, then answers by landing on `/new`. */
function site() {
  const state = { moved: false };
  const fetcher = {
    async fetch(request) {
      if (request.url === OLD) {
        return state.moved
          ? fakeResponse(request.url, NEW_PAGE, 200, { finalUrl: NEW, redirects: [NEW] })
          : fakeResponse(request.url, OLD_PAGE);
      }
      if (request.url === NEW) return fakeResponse(request.url, NEW_PAGE);
      throw new Error(`no route for ${request.url}`);
    },
  };
  return { state, fetcher };
}

/** alice pins `/old`; the site moves; `holder` (if any) pins `/new`. */
async function armed(holder) {
  const { state, fetcher } = site();
  const store = new MemoryStore();
  const clock = { at: '2026-12-13T12:00:00.000Z' };
  const engine = new PresenceEngine({ store, fetcher, now: () => new Date(clock.at) });
  await engine.init();
  const [old] = await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  state.moved = true;
  let fresh = null;
  if (holder) {
    clock.at = '2026-12-13T12:30:00.000Z';
    const [created] = await engine.importUrls([NEW], { ownerId: holder === 'alice' ? 'owner-alice' : 'owner-bob' });
    fresh = created.listing;
  }
  clock.at = '2026-12-13T13:00:00.000Z';
  return { engine, store, state, fetcher, old: old.listing, fresh, clock };
}

async function refusal(promise) {
  try {
    await promise;
    return null;
  } catch (cause) {
    return cause;
  }
}

// ---------------------------------------------------------------- the sentences

test('importMovedRefusal: names both addresses, says whose page it is, and never an owner id', () => {
  const sentence = importMovedRefusal(OLD, NEW);
  assert.match(sentence, /https:\/\/directory\.example\.com\/old now answers at https:\/\/directory\.example\.com\/new/);
  assert.match(sentence, /which another owner has pinned/);
  assert.match(sentence, /this import recorded nothing/);
  assert.match(sentence, /move this listing's pin to the address the site now serves/);
  assert.doesNotMatch(sentence, /owner-alice|owner-bob/, 'the sentence never names an owner id');
  assert.doesNotMatch(sentence, /lst_/, 'and never a listing id');
  assert.equal(sentence.includes('\n'), false, 'one line, as the CLI prints it');
  assert.equal(sentence, importMovedRefusal(OLD, NEW), 'one sentence, not a per-door copy');
  assert.notEqual(sentence, checkIdentityRefusal(OLD, NEW), 'the import speaks for itself, not for a check');
});

test('importDuplicateRefusal: names both addresses, says it is the owner’s own row', () => {
  const sentence = importDuplicateRefusal(OLD, NEW);
  assert.match(sentence, /https:\/\/directory\.example\.com\/old now answers at https:\/\/directory\.example\.com\/new/);
  assert.match(sentence, /which is your own listing/);
  assert.match(sentence, /one page is one listing/);
  assert.match(sentence, /this import recorded nothing/);
  assert.doesNotMatch(sentence, /owner-alice|owner-bob|lst_/);
  assert.notEqual(sentence, checkDuplicateRefusal(OLD, NEW), 'the import is a re-import, and says so');
});

// ---------------------------------------------------------------- the engine

test('engine: re-importing a pin that lands on your own other row is refused and writes nothing', async () => {
  const { engine, store, old, fresh } = await armed('alice');
  const before = await store.getListing(old.id);
  const observationsBefore = (await store.listObservations(old.id)).length;
  const healthBefore = (await store.latestHealth(old.id)).length;

  const cause = await refusal(engine.importUrls([OLD], { ownerId: 'owner-alice' }));

  assert.ok(cause instanceof ListingDuplicateError, `expected ListingDuplicateError, got ${cause?.name}`);
  assert.equal(cause.message, importDuplicateRefusal(OLD, NEW), 'the kernel’s one sentence');

  const after = await store.getListing(old.id);
  assert.equal(after.name, before.name, 'the other row’s page did not rename it');
  assert.equal(after.lastCheckedAt, before.lastCheckedAt, 'the listing was not marked checked');
  assert.equal(after.updatedAt, before.updatedAt, 'nothing about the row moved');
  assert.equal((await store.listObservations(old.id)).length, observationsBefore, 'no observation appended');
  assert.equal((await store.latestHealth(old.id)).length, healthBefore, 'no health rows appended');
  const latest = await store.latestObservation(old.id);
  assert.equal(latest.facts.title, 'Alice Old Page', 'the row still describes the page alice pinned');
  assert.deepEqual((await store.listEvents(old.id)).map((event) => event.type), ['imported'], 'no note, no check');

  assert.equal((await store.listObservations(fresh.id)).length, 1, 'the row that holds the page is untouched');
  assert.equal((await store.listListings({ ownerId: 'owner-alice' })).length, 2);
});

test('engine: re-importing a pin that lands on another owner’s row is `listing_owned`, and writes nothing', async () => {
  const { engine, store, old, fresh } = await armed('bob');
  const cause = await refusal(engine.importUrls([OLD], { ownerId: 'owner-alice' }));

  assert.ok(cause instanceof ListingOwnedError, `expected ListingOwnedError, got ${cause?.name}`);
  assert.equal(cause.message, importMovedRefusal(OLD, NEW), 'the kernel’s one sentence');

  const after = await store.getListing(old.id);
  assert.equal(after.lastCheckedAt, old.lastCheckedAt, 'alice’s row was not marked checked');
  assert.equal((await store.listObservations(old.id)).length, 1, 'no observation appended');
  assert.deepEqual((await store.listEvents(old.id)).map((event) => event.type), ['imported']);
  assert.equal((await store.getListing(fresh.id)).ownerId, 'owner-bob', 'bob still holds his row');
  assert.equal((await store.listObservations(fresh.id)).length, 1, 'and it was not re-observed');
});

test('engine: a move to an address nobody holds is an ordinary re-import', async () => {
  const { engine, store, old } = await armed(null);
  const [result] = await engine.importUrls([OLD], { ownerId: 'owner-alice' });

  assert.equal(result.created, false, 'the pin is still the row');
  assert.equal(result.error, null);
  assert.equal((await store.listObservations(old.id)).length, 2, 'the move was recorded');
  const latest = await store.latestObservation(old.id);
  assert.equal(latest.facts.title, 'Alice New Page', 'the pin followed the site');
  assert.equal(latest.fetch.finalUrl, NEW);
});

test('engine: a page that never moved re-imports as it always did', async () => {
  const { engine, store } = (() => {
    const { fetcher } = site();
    const store = new MemoryStore();
    const engine = new PresenceEngine({ store, fetcher });
    return { engine, store };
  })();
  await engine.init();
  await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  const [result] = await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  assert.equal(result.created, false);
  assert.equal(result.error, null);
  const rows = await store.listListings({ ownerId: 'owner-alice' });
  assert.equal(rows.length, 1);
  assert.equal((await store.listObservations(rows[0].id)).length, 2);
});

test('engine: the new-import fold is unchanged — another spelling still folds into the row that holds the page', async () => {
  const store = new MemoryStore();
  const fetcher = {
    async fetch(request) {
      // `http://x` answers by landing on the pinned `https://x` — one page, two spellings.
      if (request.url === 'http://directory.example.com/old') {
        return fakeResponse(request.url, OLD_PAGE, 200, { finalUrl: OLD, redirects: [OLD] });
      }
      if (request.url === OLD) return fakeResponse(request.url, OLD_PAGE);
      throw new Error(`no route for ${request.url}`);
    },
  };
  const engine = new PresenceEngine({ store, fetcher });
  await engine.init();
  await engine.importUrls([OLD], { ownerId: 'owner-alice' });
  const [folded] = await engine.importUrls(['http://directory.example.com/old'], { ownerId: 'owner-alice' });

  assert.equal(folded.created, false, 'a fold, not a second row');
  assert.equal(folded.listing.url, OLD, 'the pin keeps the URL the first caller typed');
  assert.equal((await store.listListings({ ownerId: 'owner-alice' })).length, 1);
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
  const dir = mkdtempSync(join(tmpdir(), 'presencekit-import-moved-'));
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

test('CLI: re-importing a moved pin that lands on your own other row is one line, exit 1, and writes nothing', async () => {
  const fixture = await cliFixture();
  const { base, store, run } = fixture;
  try {
    const common = ['--store', store, '--min-interval', '0'];
    assert.equal((await run(['import', `${base}/old`, '--owner', 'alice', ...common])).code, 0);
    fixture.state.moved = true;
    assert.equal((await run(['import', `${base}/new`, '--owner', 'alice', ...common])).code, 0);

    const rows = JSON.parse((await run(['list', '--owner', 'alice', '--json', ...common])).out);
    assert.equal(rows.length, 2, 'two rows for one page — the state the import has to answer honestly');
    const oldId = rows.find((row) => row.listing.url.endsWith('/old')).listing.id;

    const again = await run(['import', `${base}/old`, '--owner', 'alice', ...common]);
    assert.equal(again.code, 1, 'a refused import is not a success');
    assert.equal(again.err.trim().split('\n').length, 1, `one line, no stack: ${again.err}`);
    assert.match(again.err, /now answers at .*\/new, which is your own listing — one page is one listing/);
    assert.match(again.err, /this import recorded nothing/);
    assert.doesNotMatch(again.err, /at Object\.|at Module\.|TypeError/, 'no stack');

    const show = JSON.parse((await run(['show', oldId, '--owner', 'alice', '--json', ...common])).out);
    assert.equal(show.listing.name, 'Alice Old Page', 'the other row’s page did not land here');
    assert.equal((show.observations ?? []).length, 1, 'still only the first import observation');
    assert.equal((show.observations ?? [])[0].facts.title, 'Alice Old Page');
    assert.deepEqual((show.events ?? []).map((event) => event.type), ['imported']);
  } finally {
    await fixture.close();
  }
});

test('REST: re-importing a moved pin is 409 listing_duplicate (own) or listing_owned (theirs), and the document declares both', async () => {
  const own = await armed('alice');
  const ownServer = await startServer({ engine: own.engine, port: 0, tokens: { 'tok-alice': 'owner-alice' } });
  try {
    const response = await fetch(`${ownServer.url}/api/listings`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
      body: JSON.stringify({ url: OLD }),
    });
    const json = await response.json();
    assert.equal(response.status, 409, JSON.stringify(json));
    assert.equal(json.error, 'listing_duplicate');
    assert.match(json.message, /which is your own listing/);
    assert.doesNotMatch(JSON.stringify(json), /owner-alice|lst_/, 'the body never names an owner or listing id');

    const document = await (await fetch(`${ownServer.url}/openapi.json`)).json();
    const responses = document.paths['/api/listings'].post.responses;
    assert.ok(responses['409'], 'the served document declares the 409 the door answers');
    assert.match(responses['409'].description, /listing_owned/);
    assert.match(responses['409'].description, /listing_duplicate/);
  } finally {
    await ownServer.close();
  }

  const theirs = await armed('bob');
  const theirServer = await startServer({
    engine: theirs.engine,
    port: 0,
    tokens: { 'tok-alice': 'owner-alice' },
  });
  try {
    const response = await fetch(`${theirServer.url}/api/listings`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok-alice', 'content-type': 'application/json' },
      body: JSON.stringify({ url: OLD }),
    });
    const json = await response.json();
    assert.equal(response.status, 409, JSON.stringify(json));
    assert.equal(json.error, 'listing_owned', 'an ownership line was crossed, so it says so');
    assert.match(json.message, /which another owner has pinned/);
    assert.doesNotMatch(JSON.stringify(json), /owner-bob/, 'never the other owner’s id');
  } finally {
    await theirServer.close();
  }
});

test('MCP: import_listing answers the refusal as a tool result error, not a fetch failure', async () => {
  const { engine, store, old } = await armed('alice');
  const handler = createMcpHandler({ engine, ownerId: 'owner-alice' });
  const imported = await handler.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'import_listing', arguments: { url: OLD } },
  });

  assert.equal(imported.result.isError, true, 'a refusal is not a success');
  const text = imported.result.content[0].text;
  assert.match(text, /which is your own listing/);
  assert.match(text, /this import recorded nothing/);
  assert.doesNotMatch(text, /fetch failed/, 'a conflict, not an outage');
  assert.equal((await store.listObservations(old.id)).length, 1, 'nothing was recorded');
});
