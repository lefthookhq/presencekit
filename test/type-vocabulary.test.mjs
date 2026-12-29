/**
 * A listing type is a word from one table, and every door that takes one reads that table.
 *
 * Before this suite the six type words lived in four places: `TYPE_PROFILES` (the table), the MCP
 * tool schema (a hand-kept array), and two unchecked `as ListingType` casts — the CLI flag and the
 * REST import body. Only the MCP schema was checked, so an unknown word crossed the other doors
 * unexamined, and both failures were silent:
 *  - `import <url> --type bogus` stored a listing whose `type` is `bogus`, graded by the `other`
 *    profile with nothing saying the grade was a fallback;
 *  - `import <already-pinned-url> --type review_site` answered `1 ok` and left the stored type
 *    alone, so the documented `--type` override did nothing on exactly the rows it is for;
 *  - `list --status applied` on a store full of verified rows printed "no listings yet — try:
 *    presencekit import <url>", a false claim about the store.
 *
 * What this suite pins: `LISTING_TYPES`/`isListingType` derived from `TYPE_PROFILES`; the engine
 * refuses an unknown type before any fetch or write; an explicit type replaces the stored one and
 * the health is regraded under the new profile; CLI = one line + exit 2; REST = 400 `invalid_type`
 * with the vocabulary; MCP schema enum == the kernel's table; and an empty filtered list says so.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  InvalidTypeError,
  LISTING_TYPES,
  MemoryStore,
  PresenceEngine,
  TYPE_PROFILES,
  isListingType,
  openApiDocument,
  startServer,
  toolDefinitions,
  typeRefusal,
} from '../dist/index.js';
import { PAGE_V1 } from './helpers/fixtures.mjs';

const run = promisify(execFile);
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const SIX = ['partner_directory', 'marketplace', 'review_site', 'industry_directory', 'app_store', 'other'];
const EIGHT = ['target', 'verified', 'applied', 'in_review', 'live', 'rejected', 'declined', 'lapsed'];
const stackLine = /\n\s+at [^\n]+/;

let fixture;
let origin;

before(async () => {
  fixture = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no robots here');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE_V1);
  });
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${fixture.address().port}`;
});

after(async () => {
  await new Promise((resolve) => fixture.close(resolve));
});

async function cli(args) {
  try {
    const { stdout, stderr } = await run('node', [CLI, ...args], { env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

const storeDir = () => mkdtemp(join(tmpdir(), 'presencekit-type-'));

function engineWith(store) {
  const fetcher = {
    calls: 0,
    async fetch() {
      this.calls += 1;
      throw new Error('the fetcher must not be called');
    },
  };
  const engine = new PresenceEngine({ store, fetcher, now: () => new Date('2026-12-11T00:00:00.000Z') });
  return { engine, fetcher };
}

function assertUsage(result, expected) {
  assert.equal(result.code, 2, `exit code (stderr: ${result.stderr})`);
  assert.equal(result.stdout, '', 'a usage refusal writes nothing to stdout');
  assert.ok(!stackLine.test(result.stderr), `stderr must be one sentence, got a stack:\n${result.stderr}`);
  assert.equal(result.stderr.trim().split('\n').length, 1, `one line expected, got:\n${result.stderr}`);
  assert.match(result.stderr, expected);
}

// --- the vocabulary ---------------------------------------------------------------------------

test('LISTING_TYPES is the profile table’s own keys, not a second hand-kept list', () => {
  assert.deepEqual(LISTING_TYPES, Object.keys(TYPE_PROFILES));
  assert.deepEqual([...LISTING_TYPES].sort(), [...SIX].sort());
});

test('isListingType: six words, and nothing that only looks like one', () => {
  for (const type of SIX) assert.equal(isListingType(type), true, type);
  for (const value of ['bogus', '', 'Partner_Directory', 'partner-directory', null, undefined, 42, {}, []]) {
    assert.equal(isListingType(value), false, JSON.stringify(value));
  }
});

test('the refusal names every word, so a reader can act on it instead of guessing', () => {
  const message = typeRefusal('bogus');
  assert.match(message, /"bogus" is not a listing type/);
  for (const type of SIX) assert.ok(message.includes(type), `${type} missing from: ${message}`);
  assert.ok(!message.includes('\n'), 'a refusal is one sentence');
  assert.match(typeRefusal(42), /^42 is not a listing type/);
});

// --- the engine: refused before any fetch or write ---------------------------------------------

test('the engine refuses an unknown type before the fetch and before the write', async () => {
  const store = new MemoryStore();
  const { engine, fetcher } = engineWith(store);
  await engine.init();
  await assert.rejects(
    engine.importUrls([`${origin}/partners/acme`], { ownerId: 'alice', type: 'bogus' }),
    (error) => error instanceof InvalidTypeError && /not a listing type/.test(error.message),
  );
  assert.equal(fetcher.calls, 0, 'no page was fetched for a request that could never be stored');
  assert.deepEqual(await store.listListings(), [], 'nothing was written');
});

test('a type the vocabulary knows is stored as given', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: { async fetch() { return new ResponseLike(PAGE_V1); } } });
  await engine.init();
  const [result] = await engine.importUrls([`${origin}/partners/acme`], { ownerId: 'alice', type: 'marketplace' });
  assert.equal(result.listing.type, 'marketplace');
  assert.equal((await store.getListing(result.listing.id)).type, 'marketplace');
});

// --- the override on an existing listing -------------------------------------------------------

test('an explicit type replaces the stored one and the health is regraded under the new profile', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: { async fetch() { return new ResponseLike(PAGE_V1); } } });
  await engine.init();

  const [first] = await engine.importUrls([`${origin}/partners/acme`], { ownerId: 'alice', type: 'partner_directory' });
  const copyBefore = first.health.find((score) => score.axis === 'allowed').checks.find((check) => check.id === 'allowed.copy-length');
  assert.notEqual(copyBefore?.ok, null, 'a directory profile has a copy rule to grade against');

  const [second] = await engine.importUrls([`${origin}/partners/acme`], { ownerId: 'alice', type: 'review_site' });
  assert.equal(second.created, false, 'the URL is already pinned: this is an update');
  assert.equal(second.listing.id, first.listing.id, 'the same row, not a second one');
  assert.equal((await store.getListing(first.listing.id)).type, 'review_site', 'the override reached the store');

  const copyAfter = second.health.find((score) => score.axis === 'allowed').checks.find((check) => check.id === 'allowed.copy-length');
  assert.equal(copyAfter?.ok, null, 'a review site declares no submission copy, so the check is inapplicable');
  assert.match(copyAfter?.detail ?? copyAfter?.reason ?? '', /no copy-length rule for a review_site surface/);
  assert.equal((await store.listListings()).length, 1, 'one listing, not two');
  assert.equal((await store.listObservations(first.listing.id)).length, 2, 'the re-import is a second observation');
});

// --- the CLI -----------------------------------------------------------------------------------

test('CLI import refuses an unknown --type: one line, exit 2, nothing imported', async () => {
  const dir = await storeDir();
  const result = await cli(['import', `${origin}/partners/acme`, '--type', 'bogus', '--store', `fs:${dir}`, '--owner', 'alice']);
  assertUsage(result, /"bogus" is not a listing type — use one of: partner_directory, /);
  const list = await cli(['list', '--store', `fs:${dir}`, '--owner', 'alice', '--json']);
  assert.equal(list.code, 0);
  assert.deepEqual(JSON.parse(list.stdout), [], 'the refused import stored nothing');
});

test('CLI import honours --type on a listing it already pinned', async () => {
  const dir = await storeDir();
  const first = await cli(['import', `${origin}/partners/acme`, '--store', `fs:${dir}`, '--owner', 'alice', '--json']);
  assert.equal(first.code, 0, first.stderr);
  const before = JSON.parse(first.stdout)[0].listing;
  assert.equal(before.type, 'partner_directory', 'the guess');

  const second = await cli(['import', `${origin}/partners/acme`, '--type', 'review_site', '--store', `fs:${dir}`, '--owner', 'alice', '--json']);
  assert.equal(second.code, 0, second.stderr);
  const after = JSON.parse(second.stdout)[0];
  assert.equal(after.listing.type, 'review_site');
  assert.equal(after.created, false);

  const list = await cli(['list', '--store', `fs:${dir}`, '--owner', 'alice', '--json']);
  const rows = JSON.parse(list.stdout);
  assert.equal(rows.length, 1, 'the override updated the row instead of adding another');
  assert.equal(rows[0].listing.type, 'review_site');
});

test('CLI list refuses an unknown --type and an unknown --status, naming the vocabulary', async () => {
  const dir = await storeDir();
  assertUsage(
    await cli(['list', '--type', 'bogus', '--store', `fs:${dir}`]),
    /"bogus" is not a listing type — use one of: partner_directory, /,
  );
  const status = await cli(['list', '--status', 'bogus', '--store', `fs:${dir}`]);
  assertUsage(status, /"bogus" is not a listing status — use one of: target, verified, applied/);
  for (const word of EIGHT) assert.ok(status.stderr.includes(word), `${word} missing from: ${status.stderr}`);
});

test('CLI list tells the truth about an empty result: no match is not "no listings yet"', async () => {
  const dir = await storeDir();
  const empty = await cli(['list', '--status', 'applied', '--store', `fs:${dir}`, '--owner', 'alice']);
  assert.equal(empty.code, 0);
  assert.match(empty.stdout, /no listings yet — try: presencekit import <url>/, 'a genuinely empty store');

  const seeded = await cli(['import', `${origin}/partners/acme`, '--store', `fs:${dir}`, '--owner', 'alice']);
  assert.equal(seeded.code, 0, seeded.stderr);

  const noMatch = await cli(['list', '--status', 'applied', '--store', `fs:${dir}`, '--owner', 'alice']);
  assert.equal(noMatch.code, 0);
  // The count is the caller's, and the sentence names whose view is empty: `list` is that owner's
  // view (never the whole store), so "in this store" would be a claim about rows the caller cannot open.
  assert.match(noMatch.stdout, /no listings match --status applied — owner alice has 1 listing\(s\)/);
  assert.ok(!noMatch.stdout.includes('no listings yet'), `a filtered empty list must not claim the store is empty:\n${noMatch.stdout}`);

  const byType = await cli(['list', '--type', 'app_store', '--store', `fs:${dir}`, '--owner', 'alice']);
  assert.match(byType.stdout, /no listings match --type app_store — owner alice has 1 listing\(s\)/);
});

// --- the REST door -----------------------------------------------------------------------------

async function restServer() {
  const store = new MemoryStore();
  const engine = new PresenceEngine({ store, fetcher: { async fetch() { return new ResponseLike(PAGE_V1); } } });
  await engine.init();
  const server = await startServer({ engine, tokens: { tok: 'owner-alice' }, port: 0, host: '127.0.0.1' });
  return { store, server };
}

test('REST refuses an unknown type as 400 invalid_type, with the vocabulary and nothing stored', async () => {
  const { store, server } = await restServer();
  try {
    const response = await fetch(`${server.url}/api/listings`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${origin}/partners/acme`, type: 'bogus' }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error, 'invalid_type');
    assert.match(body.message, /"bogus" is not a listing type/);
    assert.deepEqual(body.allowed, LISTING_TYPES);
    assert.deepEqual(await store.listListings(), [], 'a refused import writes nothing');
  } finally {
    await server.close();
  }
});

test('REST honours a known type, and the served document declares the same six words', async () => {
  const { store, server } = await restServer();
  try {
    const response = await fetch(`${server.url}/api/listings`, {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ url: `${origin}/partners/acme`, type: 'app_store' }),
    });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(body.listing.type, 'app_store');
    assert.equal((await store.listListings())[0].type, 'app_store');
  } finally {
    await server.close();
  }
  const schema = openApiDocument().paths['/api/listings'].post.requestBody.content['application/json'].schema;
  assert.deepEqual(schema.properties.type.enum, LISTING_TYPES, 'the document and the door read one table');
});

// --- the MCP surface ---------------------------------------------------------------------------

test('the MCP tool schemas carry the kernel’s type vocabulary, not a copy of it', () => {
  const tools = toolDefinitions();
  for (const name of ['list_listings', 'import_listing']) {
    const tool = tools.find((candidate) => candidate.name === name);
    // Reference equality on purpose: an array with the same six words in the same order is still a
    // second table, and the next type added to TYPE_PROFILES would leave it behind.
    assert.equal(tool.inputSchema.properties.type.enum, LISTING_TYPES, name);
    assert.deepEqual(tool.inputSchema.properties.type.enum, LISTING_TYPES, name);
  }
});

// --- a tiny Fetcher implementation for the in-process tests -------------------------------------

class ResponseLike {
  constructor(html) {
    this.url = `${origin}/partners/acme`;
    this.finalUrl = this.url;
    this.status = 200;
    this.headers = { 'content-type': 'text/html; charset=utf-8' };
    this.body = html;
    this.bytes = Buffer.byteLength(html);
    this.fetchedAt = '2026-12-11T00:00:00.000Z';
    this.durationMs = 1;
    this.redirects = [];
    this.attempts = 1;
  }
}
