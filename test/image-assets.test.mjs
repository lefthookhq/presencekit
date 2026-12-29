/**
 * the asset spec counted images it never looked at.
 *
 * `allowed.asset-spec` read `facts.images.length > 0` and passed. Every profile that has a logo
 * declares a minimum for it (`logoMinPx`: 512 on a directory card, 1024 for an app-store icon), and
 * counting `<img>` tags cannot hold that promise. Measured on a real fixture before the fix, with
 * `--type app_store` (which asks for 1024px):
 *
 *   page with <img src="/logo-404.png">   → ok: true, "1 image asset(s) found", allowed healthy 100
 *   page with a 1×1 tracking pixel        → ok: true, "1 image asset(s) found", allowed healthy 100
 *
 * One of those assets does not exist and the other is not a logo. The contract now: the row passes
 * only when an image was **read and measured**; with no probe it is `ok: null` naming what it could
 * not verify; a measured image below the declared minimum is `false`; a refusal (robots, sign-in
 * wall, a format this build cannot measure) is `ok: null`, never a broken asset.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HttpImageProbe,
  PresenceEngine,
  MemoryStore,
  computeHealth,
  extractFacts,
  imageSize,
  profileFor,
} from '../dist/index.js';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

/* ------------------------------------------------------------------ fixtures: real image headers */

function png(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return new Uint8Array(bytes);
}

function gif(width, height) {
  const bytes = Buffer.alloc(13);
  bytes.write('GIF89a', 0, 'ascii');
  bytes.writeUInt16LE(width, 6);
  bytes.writeUInt16LE(height, 8);
  return new Uint8Array(bytes);
}

function jpeg(width, height) {
  const bytes = Buffer.alloc(21);
  bytes[0] = 0xff;
  bytes[1] = 0xd8; // SOI
  bytes[2] = 0xff;
  bytes[3] = 0xc0; // SOF0
  bytes.writeUInt16BE(17, 4); // segment length
  bytes[6] = 8; // precision
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  bytes[11] = 3; // components
  bytes[20] = 0xff;
  bytes[21 - 1] = 0xd9;
  return new Uint8Array(bytes);
}

function webp(width, height) {
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0, 'ascii');
  bytes.writeUInt32LE(22, 4);
  bytes.write('WEBP', 8, 'ascii');
  bytes.write('VP8X', 12, 'ascii');
  bytes.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  bytes[24] = w & 0xff;
  bytes[25] = (w >> 8) & 0xff;
  bytes[26] = (w >> 16) & 0xff;
  bytes[27] = h & 0xff;
  bytes[28] = (h >> 8) & 0xff;
  bytes[29] = (h >> 16) & 0xff;
  return new Uint8Array(bytes);
}

function svg(attrs) {
  return new Uint8Array(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" ${attrs}></svg>`, 'utf8'));
}

test('imageSize reads the dimensions from the bytes, for the formats a listing page ships', () => {
  assert.deepEqual(imageSize(png(1024, 512)), { width: 1024, height: 512, format: 'png' });
  assert.deepEqual(imageSize(gif(64, 32)), { width: 64, height: 32, format: 'gif' });
  assert.deepEqual(imageSize(jpeg(1200, 630)), { width: 1200, height: 630, format: 'jpeg' });
  assert.deepEqual(imageSize(webp(800, 600)), { width: 800, height: 600, format: 'webp' });
  assert.deepEqual(imageSize(svg('width="1024" height="1024"')), { width: 1024, height: 1024, format: 'svg' });
  assert.deepEqual(imageSize(svg('viewBox="0 0 48 48"')), { width: 48, height: 48, format: 'svg' });
  // Unmeasurable is `null`, not a guess: an ICO, a truncated header, and HTML served as an image.
  assert.equal(imageSize(new Uint8Array([0, 0, 1, 0, 1, 0, 32, 32])), null);
  assert.equal(imageSize(new Uint8Array(Buffer.from('<html><body>not an image</body></html>'))), null);
  assert.equal(imageSize(png(1024, 1024).subarray(0, 16)), null);
});

/* ------------------------------------------------------------------ unit: the adapter */

function fakeResponse(url, status, bodyBytes, contentType) {
  return {
    url,
    finalUrl: url,
    status,
    headers: contentType ? { 'content-type': contentType } : {},
    body: '',
    bodyBytes,
    bytes: bodyBytes?.length ?? 0,
    fetchedAt: 'x',
    durationMs: 1,
    redirects: [],
    attempts: 1,
  };
}

test('the probe keeps refusals out of `ok: false`: robots, access walls, unsupported formats', async () => {
  const fetcher = {
    async fetch(request) {
      const tail = (request.url.split('/').pop() ?? '').replace(/\.[a-z0-9]+$/, '');
      if (tail === 'blocked') {
        const error = new Error('blocked by robots.txt: https://a.example/blocked — "Disallow: /"');
        error.name = 'RobotsRefusalError';
        throw error;
      }
      if (tail === 'signin') return fakeResponse(request.url, 403, new Uint8Array(0), 'image/png');
      if (tail === 'dead') return fakeResponse(request.url, 404, new Uint8Array(0), 'text/html');
      if (tail === 'icon') return fakeResponse(request.url, 200, new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16]), 'image/x-icon');
      if (tail === 'boom') throw new Error('connect ECONNRESET');
      return fakeResponse(request.url, 200, png(1024, 1024), 'image/png');
    },
  };
  const results = await new HttpImageProbe(fetcher).probe([
    'https://a.example/ok.png',
    'https://a.example/dead.png',
    'https://a.example/blocked.png',
    'https://a.example/signin.png',
    'https://a.example/icon.ico',
    'https://a.example/boom.png',
  ]);
  const byName = Object.fromEntries(results.map((r) => [r.url.split('/').pop(), r]));

  assert.equal(byName['ok.png'].ok, true);
  assert.deepEqual([byName['ok.png'].width, byName['ok.png'].height, byName['ok.png'].format], [1024, 1024, 'png']);
  assert.equal(byName['dead.png'].ok, false, 'an image that answered 404 is a broken asset');
  assert.equal(byName['dead.png'].status, 404);
  assert.equal(byName['blocked.png'].ok, null, 'a robots refusal was never requested');
  assert.equal(byName['blocked.png'].reason, 'robots');
  assert.equal(byName['signin.png'].ok, null, 'a 403 is a wall, not a missing image');
  assert.equal(byName['signin.png'].reason, 'access-refused');
  assert.equal(byName['icon.ico'].ok, null, 'a format this build cannot measure is unknown, not broken');
  assert.equal(byName['icon.ico'].reason, 'unsupported-format');
  assert.equal(byName['boom.png'].ok, null, 'a transport failure teaches nothing about the asset');
  assert.equal(byName['boom.png'].reason, 'probe-failed');
});

test('the probe asks the fetcher for bytes, not a decoded page', async () => {
  const seen = [];
  const fetcher = {
    async fetch(request) {
      seen.push(request.responseType);
      return fakeResponse(request.url, 200, png(512, 512), 'image/png');
    },
  };
  await new HttpImageProbe(fetcher).probe(['https://a.example/logo.png']);
  assert.deepEqual(seen, ['bytes']);
});

/* ------------------------------------------------------------------ unit: the health row */

function listing(overrides = {}) {
  return {
    id: 'lst_test',
    url: 'https://store.example.com/apps/acme',
    type: 'app_store',
    name: 'Acme',
    ownerId: 'owner-1',
    claimState: 'claimable',
    status: 'verified',
    howWeKnow: 'imported',
    programUrl: null,
    lastCheckedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    tags: [],
    ...overrides,
  };
}

function observation() {
  const html =
    '<title>Acme for teams</title>' +
    '<meta name="description" content="Run every partner program from one place, with a real partner portal and a clean revenue share.">' +
    '<img src="/logo.png">';
  return {
    id: 'obs_1',
    listingId: 'lst_test',
    url: 'https://store.example.com/apps/acme',
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html',
    bytes: html.length,
    contentHash: 'h1',
    facts: extractFacts(html, 'https://store.example.com/apps/acme'),
    fetch: { mode: 'third-party', finalUrl: 'https://store.example.com/apps/acme', attempts: 1, redirects: [], durationMs: 1, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

function assetCheck(assets, type = 'app_store', assetsUnchecked = []) {
  const scores = computeHealth({
    listing: listing({ type }),
    observation: observation(),
    assets,
    assetsUnchecked,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  return scores.find((s) => s.axis === 'allowed').checks.find((c) => c.id === 'allowed.asset-spec');
}

test('health: with no probe the row says what it could not verify — never a pass', () => {
  const check = assetCheck(undefined);
  assert.equal(check.ok, null, 'a tag is not a file');
  assert.match(check.detail, /1 image asset\(s\) found/);
  assert.match(check.detail, /asks for a 1024px logo minimum/);
  assert.match(check.detail, /never read, so the asset spec is unverified/);
  assert.equal(check.evidence.measured, false);

  // And the unknown does not move the score: the axis drops the weight instead of failing it.
  const scores = computeHealth({ listing: listing(), observation: observation(), now: () => new Date('2026-12-08T12:00:00.000Z') });
  assert.equal(scores.find((s) => s.axis === 'allowed').score, 100);
});

test('health: a measured image below the declared minimum fails, one above it passes', () => {
  const small = assetCheck([
    { url: 'https://store.example.com/logo.png', status: 200, ok: true, width: 64, height: 64, format: 'png' },
  ]);
  assert.equal(small.ok, false);
  assert.equal(small.detail, "64×64 image asset is below this surface's 1024px logo minimum");
  assert.equal(profileFor('app_store').logoMinPx, 1024);

  const big = assetCheck([
    { url: 'https://store.example.com/logo.png', status: 200, ok: true, width: 1024, height: 1024, format: 'png' },
  ]);
  assert.equal(big.ok, true);
  assert.equal(big.detail, "1024×1024 image asset meets this surface's 1024px logo minimum");
});

test('health: the largest measured image is the candidate, so an icon cannot fail a page whose logo is good', () => {
  const check = assetCheck([
    { url: 'https://store.example.com/favicon.png', status: 200, ok: true, width: 32, height: 32, format: 'png' },
    { url: 'https://store.example.com/logo.png', status: 200, ok: true, width: 1024, height: 1024, format: 'png' },
  ]);
  assert.equal(check.ok, true);
  assert.match(check.detail, /^1024×1024/);
});

test('health: a 404 asset fails; a refused one is unknown and named', () => {
  const broken = assetCheck([
    { url: 'https://store.example.com/logo.png', status: 404, ok: false, width: null, height: null, format: null },
  ]);
  assert.equal(broken.ok, false);
  assert.equal(broken.detail, '1 image asset(s) found but none answered (HTTP 404)');

  const refused = assetCheck([
    { url: 'https://store.example.com/logo.png', status: null, ok: null, width: null, height: null, format: null, reason: 'robots' },
    { url: 'https://store.example.com/logo2.png', status: 403, ok: null, width: null, height: null, format: null, reason: 'access-refused' },
  ]);
  assert.equal(refused.ok, null);
  assert.match(refused.detail, /^no image asset could be read: 1 refused by robots\.txt \(never requested\), 1 behind an access wall/);
});

test('health: a surface with no logo minimum does not grade an image at all — measured or absent', () => {
  // Review round on PR #4: this row used to pass on a measured image ("declares no logo minimum").
  // A pass is a claim that a rule holds; a surface that declares no floor has no rule to hold, so
  // the honest answer is inapplicable — the same shape the absent-image case below already used.
  const check = assetCheck(
    [{ url: 'https://store.example.com/shot.png', status: 200, ok: true, width: 800, height: 600, format: 'png' }],
    'review_site',
  );
  assert.equal(check.ok, null);
  assert.equal(check.inapplicable, true);
  assert.match(check.detail, /declares no logo minimum/);

  // A `review_site` declares no logo, so an absent image is nothing
  // to measure, not a rule the page broke. The old expectation was the defect written down.
  const scores = computeHealth({
    listing: listing({ type: 'review_site' }),
    observation: { ...observation(), facts: { ...observation().facts, images: [] } },
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  const none = scores.find((s) => s.axis === 'allowed').checks.find((c) => c.id === 'allowed.asset-spec');
  assert.equal(none.ok, null);
  assert.equal(none.inapplicable, true);
  assert.match(none.detail, /this surface declares no logo minimum, so the asset spec is not applicable/);
});

test('engine: a probe that throws is an unavailable measurement, not a page with a broken logo', async () => {
  const html =
    '<title>Acme for teams</title>' +
    '<meta name="description" content="Run every partner program from one place, with a real partner portal and a clean revenue share.">' +
    '<img src="/logo.png">';
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url,
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: html,
          bytes: html.length,
          fetchedAt: '2026-12-08T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    imageProbe: {
      name: 'exploding-probe',
      async probe() {
        throw new Error('probe unavailable');
      },
    },
    imageBudget: 1,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls(['https://store.example.com/apps/acme'], { ownerId: 'owner-1', type: 'app_store' });
  const check = result.health.find((s) => s.axis === 'allowed').checks.find((c) => c.id === 'allowed.asset-spec');
  assert.equal(check.ok, null);
  assert.match(check.detail, /could not be read/);
});

/* ------------------------------------------------------------------ end to end over a real network */

async function serve(routes) {
  return new Promise((resolve) => {
    const hits = [];
    const server = createServer((req, res) => {
      hits.push(req.url);
      const route = routes[req.url];
      if (!route) {
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<title>404</title>');
        return;
      }
      route(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, hits, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function html(res, img) {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(
    `<!doctype html><html><head><title>Acme for teams</title>
<meta name="description" content="Run every partner program from one place, with a real partner portal and a clean revenue share.">
</head><body><h1>Acme for teams</h1><img src="${img}" alt="Acme"></body></html>`,
  );
}

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      let parsed = null;
      try {
        parsed = JSON.parse(out);
      } catch {
        parsed = null;
      }
      resolve({ code, out, err, parsed });
    });
  });
}

test('CLI end to end: --check-images reads the asset, and without it the row says it did not', async () => {
  const site = await serve({
    '/robots.txt': (res) => {
      res.writeHead(404);
      res.end('');
    },
    '/listing': (res) => html(res, '/logo.png'),
    '/big': (res) => html(res, '/big.png'),
    '/blocked': (res) => html(res, '/blocked.png'),
    '/logo.png': (res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from(png(64, 64)));
    },
    '/big.png': (res) => {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from(png(1024, 1024)));
    },
    '/blocked.png': (res) => {
      res.writeHead(403, { 'content-type': 'image/png' });
      res.end('');
    },
  });

  const dir = await mkdtemp(join(tmpdir(), 'presencekit-image-assets-'));
  try {
    const without = await runCli(['import', `${site.base}/listing`, '--store', `fs:${dir}-a`, '--type', 'app_store', '--min-interval', '0', '--json']);
    assert.equal(without.code, 0, without.err);
    const unchecked = without.parsed[0].health
      .find((s) => s.axis === 'allowed')
      .checks.find((c) => c.id === 'allowed.asset-spec');
    assert.equal(unchecked.ok, null);
    assert.match(unchecked.detail, /never read, so the asset spec is unverified/);

    const small = await runCli(['import', `${site.base}/listing`, '--store', `fs:${dir}-b`, '--type', 'app_store', '--check-images', '1', '--min-interval', '0', '--json']);
    assert.equal(small.code, 0, small.err);
    const smallCheck = small.parsed[0].health
      .find((s) => s.axis === 'allowed')
      .checks.find((c) => c.id === 'allowed.asset-spec');
    assert.equal(smallCheck.ok, false, 'a 64×64 logo is not a 1024px app-store icon');
    assert.equal(smallCheck.detail, "64×64 image asset is below this surface's 1024px logo minimum");

    const big = await runCli(['import', `${site.base}/big`, '--store', `fs:${dir}-c`, '--type', 'app_store', '--check-images', '1', '--min-interval', '0', '--json']);
    assert.equal(big.code, 0, big.err);
    const bigCheck = big.parsed[0].health
      .find((s) => s.axis === 'allowed')
      .checks.find((c) => c.id === 'allowed.asset-spec');
    assert.equal(bigCheck.ok, true);

    const walled = await runCli(['import', `${site.base}/blocked`, '--store', `fs:${dir}-d`, '--type', 'app_store', '--check-images', '1', '--min-interval', '0', '--json']);
    assert.equal(walled.code, 0, walled.err);
    const walledCheck = walled.parsed[0].health
      .find((s) => s.axis === 'allowed')
      .checks.find((c) => c.id === 'allowed.asset-spec');
    assert.equal(walledCheck.ok, null, 'a 403 asset is a wall, not a missing logo');
    assert.match(walledCheck.detail, /behind an access wall/);

    // The probe made exactly one request per import that asked for it, and none when it did not.
    const imageHits = site.hits.filter((path) => path.endsWith('.png'));
    assert.deepEqual(imageHits, ['/logo.png', '/big.png', '/blocked.png']);
    assert.equal(
      site.hits.filter((path) => path === '/logo.png').length,
      1,
      'the run without --check-images read no asset at all',
    );
  } finally {
    site.server.close();
    for (const suffix of ['-a', '-b', '-c', '-d']) await rm(`${dir}${suffix}`, { recursive: true, force: true });
  }
});

test('CLI: --check-images is read like every other number flag — a typo is one line, exit 2', async () => {
  const result = await runCli(['import', 'https://store.example.com/apps/acme', '--check-images', 'abc', '--store', 'memory']);
  assert.equal(result.code, 2);
  assert.match(result.err.trim(), /^--check-images: "abc" is not a number$/);
  assert.equal(result.out, '');
});

test('a partial image sample cannot prove a pass or failure', () => {
  const unread = ['https://store.example.com/remaining.png'];
  for (const [surface, size] of [['review_site', 64], ['app_store', 64], ['app_store', 1024]]) {
    const row = assetCheck([
      { url: 'https://store.example.com/logo.png', status: 200, ok: true, width: size, height: size, format: 'png' },
    ], surface, unread);
    assert.equal(row.ok, null, JSON.stringify(row));
    assert.deepEqual(row.evidence.unchecked, unread);
  }
});
