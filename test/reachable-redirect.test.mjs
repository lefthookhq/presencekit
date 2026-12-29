/**
 * A pinned URL that redirects is not a dead URL.
 *
 * Measured on the built CLI against a real http fixture — a pin at `/go` answering `302 → /missing`
 * where `/missing` is a 404:
 *
 *   allowed.reachable   ok=false  "HTTP 404"   evidence { status: 404 }
 *   observation.fetch   { finalUrl: "…/missing", redirects: ["…/missing"] }
 *
 * That is the same sentence a pin whose own request answered 404 prints, and on a non-2xx page this
 * row is the one that carries the verdict (and the next step), so the finding named the wrong URL as
 * the dead one: the pin is alive, its destination is not. A two-hop chain (`/go2 → /go → /missing`)
 * read the identical `HTTP 404` with three URLs in `fetch.redirects`.
 *
 * Now a non-2xx that followed a chain names the hop and the address that returned the status, and
 * carries `finalUrl` / `redirects` in its evidence. The import's own `error` — the `note` column of
 * `presencekit import`, the `error` in `--json`, REST and MCP — is the same sentence: it printed the
 * identical `HTTP 404` and it is the first thing a reader sees. Unchanged byte-for-byte: `HTTP 200`
 * (with or without a chain) and a direct `HTTP 404` with no hops.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryStore, PresenceEngine, redirectChainDetail } from '../dist/index.js';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
const PIN = 'https://directory.example.com/partners/acme-sync';

/** The engine's own view: a fetcher that reports the chain it walked and the status it ended on. */
function fetcherFor({ status, finalUrl, redirects }) {
  return {
    async fetch(request) {
      return {
        url: request.url,
        finalUrl: finalUrl ?? request.url,
        status,
        headers: { 'content-type': 'text/html' },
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

async function importWith(fetcher) {
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    now: () => new Date('2026-12-13T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([PIN], { ownerId: 'owner-1' });
  return result;
}

const reachable = (result) => result.health.find((s) => s.axis === 'allowed').checks.find((c) => c.id === 'allowed.reachable');

test('redirectChainDetail: the sentence only exists for a chain that ended non-2xx', () => {
  const moved = { fetch: { finalUrl: 'https://directory.example.com/missing', redirects: ['https://directory.example.com/missing'] } };
  assert.equal(redirectChainDetail(PIN, moved, 404), 'HTTP 404 after 1 redirect(s): the pinned URL answered, and https://directory.example.com/missing is what returned HTTP 404');
  assert.equal(redirectChainDetail(PIN, moved, 200), null, 'a 200 is a 200, with or without a chain');
  assert.equal(redirectChainDetail(PIN, { fetch: { finalUrl: PIN, redirects: [] } }, 404), null, 'a direct 404 is the pin itself');
  assert.equal(
    redirectChainDetail(PIN, { fetch: { finalUrl: PIN, redirects: ['https://directory.example.com/x'] } }, 404),
    null,
    'a chain that ends where it started names nothing new',
  );
  const twoHops = {
    fetch: {
      finalUrl: 'https://directory.example.com/missing',
      redirects: ['https://directory.example.com/go', 'https://directory.example.com/missing'],
    },
  };
  assert.match(redirectChainDetail(PIN, twoHops, 404), /^HTTP 404 after 2 redirect\(s\)/);
});

test('engine: a pin that 302s to a 404 names the hop, not the pin', async () => {
  const finalUrl = 'https://directory.example.com/missing';
  const result = await importWith(fetcherFor({ status: 404, finalUrl, redirects: [finalUrl] }));

  const row = reachable(result);
  assert.equal(row.ok, false, 'the destination did not answer');
  assert.equal(
    row.detail,
    `HTTP 404 after 1 redirect(s): the pinned URL answered, and ${finalUrl} is what returned HTTP 404`,
  );
  assert.deepEqual(row.evidence, { status: 404, finalUrl, redirects: [finalUrl] });
  const allowed = result.health.find((s) => s.axis === 'allowed');
  assert.equal(allowed.status, 'unhealthy');
});

test('engine: a two-hop chain counts both hops and names the last address', async () => {
  const a = 'https://directory.example.com/go';
  const b = 'https://directory.example.com/missing';
  const result = await importWith(fetcherFor({ status: 404, finalUrl: b, redirects: [a, b] }));

  const row = reachable(result);
  assert.equal(row.detail, `HTTP 404 after 2 redirect(s): the pinned URL answered, and ${b} is what returned HTTP 404`);
  assert.deepEqual(row.evidence.redirects, [a, b]);
});

test('engine: a direct 404 is unchanged — one clause, one field', async () => {
  const result = await importWith(fetcherFor({ status: 404, redirects: [] }));

  const row = reachable(result);
  assert.equal(row.detail, 'HTTP 404');
  assert.deepEqual(row.evidence, { status: 404 }, 'no chain, no new evidence');
});

test('engine: a 200 that followed a chain is unchanged', async () => {
  const result = await importWith(fetcherFor({ status: 200, finalUrl: 'https://directory.example.com/home', redirects: ['https://directory.example.com/home'] }));

  const row = reachable(result);
  assert.equal(row.ok, true);
  assert.equal(row.detail, 'HTTP 200');
  assert.deepEqual(row.evidence, { status: 200 });
});

test('engine: the import error names the hop too — it is the first sentence a reader sees', async () => {
  const finalUrl = 'https://directory.example.com/missing';
  const moved = await importWith(fetcherFor({ status: 404, finalUrl, redirects: [finalUrl] }));
  assert.equal(
    moved.error,
    `HTTP 404 after 1 redirect(s): the pinned URL answered, and ${finalUrl} is what returned HTTP 404`,
  );
  // The row and the error agree: one sentence for one finding, whichever door prints it.
  assert.equal(moved.error, reachable(moved).detail);

  const direct = await importWith(fetcherFor({ status: 404, redirects: [] }));
  assert.equal(direct.error, 'HTTP 404', 'a direct 404 still names the pin, which is the dead URL');

  const ok = await importWith(fetcherFor({ status: 200, finalUrl: 'https://directory.example.com/home', redirects: ['https://directory.example.com/home'] }));
  assert.equal(ok.error, null, 'a 200 is not an error, with or without a chain');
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
  if (req.url === '/go2') {
    res.writeHead(302, { location: '/go' });
    res.end();
    return;
  }
  res.writeHead(404, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><head><title>Not Found</title></head><body><h1>Not Found</h1></body></html>');
}

test('CLI: a pinned URL that redirects to a 404 names the destination in the finding', async () => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'reachable-redirect-cli-'));
  // A second store: an import whose page answers under another row of the same owner folds
  // into it, so `/go2` imported beside `/go` now updates the `/go` row (2 hops) instead of creating a
  // second row. This test measures hop naming, so each spelling gets its own store.
  const store2 = fs.mkdtempSync(path.join(os.tmpdir(), 'reachable-alias-cli-'));
  try {
    const imported = await cli(['import', `${base}/go`, '--store', `fs:${store}`, '--owner', 'local']);
    assert.equal(imported.code, 1, 'a dead destination is imported and reported unhealthy');
    assert.ok(
      imported.out.includes(`HTTP 404 after 1 redirect(s): the pinned URL answered, and ${base}/missing is what returned HTTP 404`),
      `the import summary must not name the live pin as the dead URL:\n${imported.out}`,
    );

    const importedJson = await cli(['import', `${base}/go2`, '--store', `fs:${store2}`, '--owner', 'local', '--json']);
    assert.match(JSON.parse(importedJson.out)[0].error, /^HTTP 404 after 2 redirect\(s\)/, 'the machine-readable error carries it too');

    const shownReadable = await cli(['show', '--store', `fs:${store}`, '--owner', 'local', `${base}/go`]);
    assert.match(
      shownReadable.out,
      new RegExp(`allowed\\.reachable\\s+HTTP 404 after 1 redirect\\(s\\): the pinned URL answered, and ${base}/missing is what returned HTTP 404`),
      shownReadable.out,
    );

    const shown = await cli(['show', '--store', `fs:${store}`, '--owner', 'local', `${base}/go`, '--json']);
    const rows = JSON.parse(shown.out).health.find((a) => a.axis === 'allowed').checks;
    const row = rows.find((c) => c.id === 'allowed.reachable');
    assert.equal(row.evidence.finalUrl, `${base}/missing`);
    assert.deepEqual(row.evidence.redirects, [`${base}/missing`]);

    const twoHop = await cli(['import', `${base}/go2`, '--store', `fs:${store2}`, '--owner', 'local', '--json']);
    const two = JSON.parse(twoHop.out)[0].health.find((a) => a.axis === 'allowed').checks.find((c) => c.id === 'allowed.reachable');
    assert.match(two.detail, /^HTTP 404 after 2 redirect\(s\)/);
    assert.deepEqual(two.evidence.redirects, [`${base}/go`, `${base}/missing`], 'both hops are named in evidence');

    const direct = await cli(['import', `${base}/missing`, '--store', `fs:${store}`, '--owner', 'local', '--json']);
    const plain = JSON.parse(direct.out)[0].health.find((a) => a.axis === 'allowed').checks.find((c) => c.id === 'allowed.reachable');
    assert.equal(plain.detail, 'HTTP 404', 'a pin with no chain keeps the one-clause detail');
    assert.deepEqual(plain.evidence, { status: 404 });
  } finally {
    server.close();
  }
});
