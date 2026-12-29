/**
 * Health checks distinguish a responding pin from a failed redirect destination. When the
 * explanatory text used only the final status, a fixture with a
 * pin at `/go` answering `302 → /missing` (404) read, in one report:
 *
 *   allowed.reachable      ok=false "HTTP 404 after 1 redirect(s): the pinned URL answered, and
 *                                  http://…/missing is what returned HTTP 404"
 *   allowed.required-fields  ok=null inapplicable "required fields (name) could not be read:
 *                                  the page did not answer (HTTP 404), and an error page is not the listing"
 *   content.readable       ok=false "HTTP 404: the page did not answer, so there is no document to grade"
 *   content.title-present  ok=null inapplicable "a title could not be read: the page did not answer (HTTP 404), …"
 *
 * The pin answered — a 302 — and eleven rows said it did not, on both axes, while the two headline
 * rows disagreed with each other about the same request. The hop/no-hop decision is
 * `redirectChainDetail`'s; the clause and the content verdict now read it too.
 *
 * Unchanged byte-for-byte: a direct 404 (the pin *is* the address that did not answer), a 403
 * access refusal, and every row of a 200 page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryStore, PresenceEngine, redirectChainDetail, unansweredReason } from '../dist/index.js';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
const PIN = 'https://directory.example.com/partners/acme-sync';
const FINAL = 'https://directory.example.com/missing';

function fetcherFor({ status, finalUrl, redirects, contentType = 'text/html' }) {
  return {
    async fetch(request) {
      return {
        url: request.url,
        finalUrl: finalUrl ?? request.url,
        status,
        headers: { 'content-type': contentType },
        body: '<!doctype html><html><head><title>Not Found</title></head><body><h1>Not Found</h1></body></html>',
        bytes: 80,
        fetchedAt: '2026-12-13T00:00:00.000Z',
        durationMs: 1,
        redirects,
        attempts: 1 + redirects.length,
      };
    },
  };
}

async function importWith(fetcher, type = 'partner_directory') {
  const engine = new PresenceEngine({ store: new MemoryStore(), fetcher, now: () => new Date('2026-12-13T12:00:00.000Z') });
  await engine.init();
  const [result] = await engine.importUrls([PIN], { ownerId: 'owner-1', type });
  return result;
}

const rows = (result, axis) => result.health.find((s) => s.axis === axis).checks;
const row = (result, axis, id) => rows(result, axis).find((c) => c.id === id);

test('unansweredReason: the clause names the hop exactly when the headline row does', () => {
  const moved = { fetch: { finalUrl: FINAL, redirects: [FINAL] } };
  assert.equal(
    unansweredReason(PIN, moved, 404),
    'the pinned URL answered; the address it redirected to returned HTTP 404',
  );
  assert.equal(
    unansweredReason(PIN, { fetch: { finalUrl: PIN, redirects: [] } }, 404),
    'the page did not answer (HTTP 404)',
    'a direct 404 keeps the one-clause wording',
  );
  assert.equal(
    unansweredReason(PIN, { fetch: { finalUrl: FINAL, redirects: [FINAL] } }, 200),
    'the page did not answer (HTTP 200)',
    'the clause is only ever asked about a non-2xx page, and it does not invent a hop on a 200',
  );
  // One predicate, two sentences: the clause says "hop" iff the verdict row says "hop".
  for (const observation of [moved, { fetch: { finalUrl: PIN, redirects: [] } }]) {
    const hop = redirectChainDetail(PIN, observation, 404);
    assert.equal(
      unansweredReason(PIN, observation, 404) !== 'the page did not answer (HTTP 404)',
      hop !== null,
      'the clause and the detail must agree that a chain moved',
    );
  }
});

test('engine: on a chain, no row in the report says the pin did not answer', async () => {
  const result = await importWith(fetcherFor({ status: 404, finalUrl: FINAL, redirects: [FINAL] }));

  const reachable = row(result, 'allowed', 'allowed.reachable');
  const readable = row(result, 'content', 'content.readable');
  assert.equal(
    readable.detail,
    reachable.detail,
    'one finding, one sentence: the two verdict rows must read identically',
  );
  assert.equal(
    readable.detail,
    `HTTP 404 after 1 redirect(s): the pinned URL answered, and ${FINAL} is what returned HTTP 404`,
  );
  assert.deepEqual(readable.evidence, { status: 404, finalUrl: FINAL, redirects: [FINAL] }, 'the hop is in the evidence');

  const clause = 'the pinned URL answered; the address it redirected to returned HTTP 404';
  const inapplicable = [...rows(result, 'allowed'), ...rows(result, 'content')].filter(
    (c) => c.ok === null && c.inapplicable === true,
  );
  assert.ok(inapplicable.length >= 10, `expected the fact rows on both axes, got ${inapplicable.length}`);
  for (const c of inapplicable) {
    assert.ok(c.detail.includes(clause), `${c.id} must name the hop, not the pin: ${c.detail}`);
    assert.ok(!c.detail.includes('the page did not answer'), `${c.id} still calls the live pin dead: ${c.detail}`);
  }
});

test('engine: a two-hop chain names the hop in the clause too', async () => {
  const a = 'https://directory.example.com/go';
  const result = await importWith(fetcherFor({ status: 404, finalUrl: FINAL, redirects: [a, FINAL] }));

  assert.match(row(result, 'content', 'content.readable').detail, /^HTTP 404 after 2 redirect\(s\)/);
  assert.ok(
    row(result, 'content', 'content.title-present').detail.includes('the pinned URL answered'),
    row(result, 'content', 'content.title-present').detail,
  );
});

test('engine: a direct 404 is byte-identical — every row still names the pin', async () => {
  const result = await importWith(fetcherFor({ status: 404, redirects: [] }));

  assert.equal(row(result, 'content', 'content.readable').detail, 'HTTP 404: the page did not answer, so there is no document to grade');
  assert.deepEqual(row(result, 'content', 'content.readable').evidence, { status: 404 });
  assert.equal(
    row(result, 'content', 'content.title-present').detail,
    'a title could not be read: the page did not answer (HTTP 404), and an error page is not the listing',
  );
  assert.equal(
    row(result, 'allowed', 'allowed.required-fields').detail,
    'required fields (name, description) could not be read: the page did not answer (HTTP 404), and an error page is not the listing',
  );
  assert.equal(row(result, 'allowed', 'allowed.reachable').detail, 'HTTP 404');
});

test('engine: a 403 is still a refusal and a 200 page still grades every row', async () => {
  const refused = await importWith(fetcherFor({ status: 403, redirects: [] }));
  const access = row(refused, 'allowed', 'allowed.access');
  assert.equal(access.detail, 'HTTP 403: access refused (bot challenge or sign-in wall) — the surface exists but was not readable from here');
  assert.equal(row(refused, 'content', 'content.readable').detail, 'not evaluated: access refused, so the page content was never available');

  const okFetcher = {
    async fetch(request) {
      return {
        url: request.url,
        finalUrl: request.url,
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: '<!doctype html><html><head><title>Acme Partner Program</title><meta name="description" content="' + 'x'.repeat(120) + '"></head><body><h1>Acme</h1></body></html>',
        bytes: 200,
        fetchedAt: '2026-12-13T00:00:00.000Z',
        durationMs: 1,
        redirects: [],
        attempts: 1,
      };
    },
  };
  const ok = await importWith(okFetcher);
  assert.equal(row(ok, 'content', 'content.title-present').detail, 'Acme Partner Program');
  assert.equal(row(ok, 'content', 'content.readable'), undefined, 'a 200 page has no readable row at all');
});

/* ------------------------------------------------------ the measured case, through the CLI */

function cli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function handler(req, res) {
  if (req.url === '/robots.txt') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('User-agent: *\nAllow: /\n');
    return;
  }
  if (req.url === '/go') {
    res.writeHead(302, { location: '/missing' });
    res.end();
    return;
  }
  res.writeHead(404, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><head><title>Not Found</title></head><body><h1>Not Found</h1></body></html>');
}

test('CLI: the whole report for a redirect-to-404 names the hop, on both axes', async () => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'redirect-hop-cli-'));
  try {
    await cli(['import', `${base}/go`, '--store', `fs:${store}`, '--owner', 'local']);
    const shown = await cli(['show', '--store', `fs:${store}`, '--owner', 'local', `${base}/go`]);
    assert.equal(shown.code, 0);
    assert.ok(!shown.out.includes('the page did not answer'), `no row may call the live pin dead:\n${shown.out}`);
    const reachableLine = shown.out.split('\n').find((l) => l.includes('allowed.reachable'));
    assert.ok(
      reachableLine && reachableLine.includes(`the pinned URL answered, and ${base}/missing is what returned HTTP 404`),
      shown.out,
    );
    const readableLine = shown.out.split('\n').find((l) => l.includes('content.readable'));
    assert.equal(readableLine.replace(/\s+/g, ' ').trim(), reachableLine.replace(/\s+/g, ' ').replace('allowed.reachable', 'content.readable').trim(), 'the two verdict rows must print the same sentence');
    const hopRows = shown.out.split('\n').filter((l) => l.includes('the address it redirected to returned HTTP 404'));
    assert.ok(hopRows.length >= 10, `every explanatory row names the hop (got ${hopRows.length}):\n${shown.out}`);

    const json = await cli(['show', '--store', `fs:${store}`, '--owner', 'local', `${base}/go`, '--json']);
    const doc = JSON.parse(json.out);
    const readable = doc.health.find((a) => a.axis === 'content').checks.find((c) => c.id === 'content.readable');
    const reachable = doc.health.find((a) => a.axis === 'allowed').checks.find((c) => c.id === 'allowed.reachable');
    assert.equal(readable.detail, reachable.detail, 'the two verdict rows read the same sentence');
    assert.equal(readable.evidence.finalUrl, `${base}/missing`);

    // The direct case is untouched: the pin is the address that did not answer.
    await cli(['import', `${base}/missing`, '--store', `fs:${store}`, '--owner', 'local']);
    const direct = await cli(['show', '--store', `fs:${store}`, '--owner', 'local', `${base}/missing`, '--json']);
    const directDoc = JSON.parse(direct.out);
    const directReadable = directDoc.health.find((a) => a.axis === 'content').checks.find((c) => c.id === 'content.readable');
    assert.equal(directReadable.detail, 'HTTP 404: the page did not answer, so there is no document to grade');
    assert.deepEqual(directReadable.evidence, { status: 404 });
  } finally {
    server.close();
  }
});
