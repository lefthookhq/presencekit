import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MemoryStore,
  PresenceEngine,
  createMcpHandler,
  diffRefusal,
  startServer,
} from '../dist/index.js';
import { PAGE_V1, PAGE_V2, fakeFetcher, fakeResponse } from './helpers/fixtures.mjs';

/**
 * A diff needs two observations, and three of the kernel's doors used to answer the same `null` for
 * "no such listing", "not checked yet" and "one check is a baseline". Only the MCP tool said which;
 * the CLI printed `no observations for <url>` about a listing that plainly had one, and the REST
 * door answered a bare `{ diff: null }`. These tests hold every door to the same three states and
 * the same sentence, and the sentence is `diffRefusal` — one table, not three copies.
 */

const URL_A = 'https://directory.example.com/partners/acme-sync';

/** PAGE_V1 on the first fetch, PAGE_V2 on every one after — a listing that changed between checks. */
function changingFetcher() {
  let n = 0;
  return fakeFetcher({
    [URL_A]: (request) => {
      n += 1;
      return fakeResponse(request.url, n === 1 ? PAGE_V1 : PAGE_V2);
    },
  });
}

/* ------------------------------------------------------------------------------------------------
 * The engine seam
 * ---------------------------------------------------------------------------------------------- */

test('engine.diffState: null is "no listing", not "no observations"', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({
    store,
    fetcher: changingFetcher(),
    now: () => new Date('2026-12-11T12:00:00.000Z'),
  });
  await engine.init();
  assert.equal(await engine.diffState('lst_does_not_exist'), null);
  assert.equal(await engine.diffState('https://elsewhere.example/nope'), null);
});

test('engine.diffState: one observation is a baseline with a count, two are a report', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({
    store,
    fetcher: changingFetcher(),
    now: () => new Date('2026-12-11T12:00:00.000Z'),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_A], { ownerId: 'owner-1' });

  const afterImport = await engine.diffState(imported.listing.id);
  assert.ok(afterImport, 'the listing exists');
  assert.equal(afterImport.report, null, 'one observation is not a delta');
  assert.equal(afterImport.observations, 1);
  // The plain diff() is unchanged for programme callers: still null, still no invented delta.
  assert.equal(await engine.diff(imported.listing.id), null);

  await engine.check({ ids: [imported.listing.id] });
  const afterCheck = await engine.diffState(imported.listing.id);
  assert.ok(afterCheck);
  assert.equal(afterCheck.observations, 2);
  assert.ok(afterCheck.report, 'two observations produce a report');
  assert.equal(afterCheck.report.changes.length > 0, true, 'PAGE_V1 → PAGE_V2 is a real change');
});

test('diffRefusal: the two states read differently, and neither claims the listing is absent', () => {
  const none = diffRefusal(0);
  const one = diffRefusal(1);
  assert.match(none, /no observations yet/);
  assert.match(one, /1 observation so far/);
  assert.match(one, /baseline is not a delta/);
  assert.doesNotMatch(one, /no observations/);
  assert.notEqual(none, one);
});

/* ------------------------------------------------------------------------------------------------
 * REST
 * ---------------------------------------------------------------------------------------------- */

let server;
let alice;
let fixtureStore;
let fixtureEngine;

before(async () => {
  fixtureStore = new MemoryStore();
  fixtureEngine = new PresenceEngine({
    store: fixtureStore,
    fetcher: changingFetcher(),
    now: () => new Date('2026-12-11T12:00:00.000Z'),
  });
  await fixtureEngine.init();
  server = await startServer({
    engine: fixtureEngine,
    port: 0,
    tokens: { 'tok-alice': 'owner-alice' },
  });
  alice = { authorization: 'Bearer tok-alice', 'content-type': 'application/json' };
});

after(async () => {
  await server.close();
});

test('REST: one observation answers diff null with the count and the kernel sentence', async () => {
  const [imported] = await fixtureEngine.importUrls([URL_A], { ownerId: 'owner-alice' });
  const first = await fetch(`${server.url}/api/listings/${imported.listing.id}/diff`, { headers: alice });
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.diff, null);
  assert.equal(body.observations, 1);
  assert.equal(body.reason, diffRefusal(1), 'the REST door uses the kernel sentence, not its own');
  assert.match(body.reason, /baseline is not a delta/);

  await fixtureEngine.check({ ids: [imported.listing.id] });
  const second = await fetch(`${server.url}/api/listings/${imported.listing.id}/diff`, { headers: alice });
  const report = await second.json();
  assert.equal(report.observations, 2);
  assert.ok(report.diff, 'a second check turns the null into a report');
  assert.equal('reason' in report, false, 'a real diff needs no refusal sentence');
});

test('REST: the served document describes the two shapes the door answers', async () => {
  const document = await (await fetch(`${server.url}/openapi.json`)).json();
  const route = document.paths['/api/listings/{id}/diff'].get;
  assert.match(route.description, /observations/);
  assert.match(route.description, /baseline is not a delta/);
  assert.match(route.responses['200'].description, /diff: null/);
});

/* ------------------------------------------------------------------------------------------------
 * MCP — the tool that was already honest, now sharing the one sentence
 * ---------------------------------------------------------------------------------------------- */

test('MCP: get_diff answers the same reason and count as the other doors', async () => {
  const store = new MemoryStore();
  const engine = new PresenceEngine({
    store,
    fetcher: fakeFetcher({ [URL_A]: PAGE_V1 }),
    now: () => new Date('2026-12-11T12:00:00.000Z'),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_A], { ownerId: 'owner-mcp' });
  const handler = createMcpHandler({ engine, ownerId: 'owner-mcp' });
  const response = await handler.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_diff', arguments: { listing: imported.listing.id } },
  });
  const result = response.result;
  assert.equal(result.isError, undefined);
  assert.equal(result.data.diff, null);
  assert.equal(result.data.observations, 1);
  assert.equal(result.data.reason, diffRefusal(1), 'MCP, REST and the CLI read one sentence');
});

/* ------------------------------------------------------------------------------------------------
 * CLI — the door that told the lie, end to end against a real HTTP fixture
 * ---------------------------------------------------------------------------------------------- */

const run = promisify(execFile);
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
let cliServer;
let cliOrigin;
let cliDir;

before(async () => {
  cliServer = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('no robots here');
      return;
    }
    if (req.url.startsWith('/partners/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_V1.replaceAll('/partners/acme-sync', '/partners/acme'));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><head><title>Not found</title></head><body><h1>Not found</h1></body></html>');
  });
  await new Promise((resolve) => cliServer.listen(0, '127.0.0.1', resolve));
  cliOrigin = `http://127.0.0.1:${cliServer.address().port}`;
  cliDir = await mkdtemp(join(tmpdir(), 'presencekit-diff-baseline-'));
});

after(async () => {
  await new Promise((resolve) => cliServer.close(resolve));
});

async function cli(args) {
  try {
    const { stdout, stderr } = await run('node', [CLI, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

const base = () => ['--store', `fs:${cliDir}`, '--min-interval', '0'];

test('CLI: diff on an unknown listing says "no listing", not "no observations"', async () => {
  const result = await cli(['diff', 'lst_missing', ...base()]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /diff: no listing lst_missing/);
  assert.doesNotMatch(result.stderr, /no observations/);
});

test('CLI: diff after one check names the baseline and exits 2; after two it prints the report', async () => {
  const url = `${cliOrigin}/partners/acme`;
  const imported = await cli(['import', url, ...base(), '--json']);
  assert.equal(imported.code, 0, imported.stderr);
  const [payload] = JSON.parse(imported.stdout);
  const id = payload.listing.id;
  assert.equal(payload.listing.lastCheckedAt !== null, true, 'import checks the page: one observation exists');

  const baseline = await cli(['diff', id, ...base()]);
  assert.equal(baseline.code, 2);
  assert.match(baseline.stderr, /1 observation so far — a baseline is not a delta/);
  assert.match(baseline.stderr, new RegExp(`run presencekit check ${id}`));
  assert.doesNotMatch(baseline.stderr, /no observations/, 'the CLI reports the existing baseline');

  const checked = await cli(['check', id, ...base()]);
  assert.equal(checked.code, 0, checked.stderr);

  const report = await cli(['diff', id, ...base()]);
  assert.equal(report.code, 0, report.stderr);
  assert.match(report.stdout, /^no changes$/m, 'the fixture is stable between two checks');
  assert.doesNotMatch(report.stderr, /baseline/);
});
