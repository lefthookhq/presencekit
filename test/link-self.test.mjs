import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryStore, PresenceEngine, extractFacts, selfIdentities } from '../dist/index.js';

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const PAGE = `<!doctype html><html><head><title>Acme Sync</title>
<meta name="description" content="Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.">
</head><body><h1>Acme Sync</h1>
<a href="/partners/acme-sync">Home</a>
<a href="/partners/acme-sync/#top">Home again</a>
<a href="https://www.directory.example.com/partners/acme-sync?utm_source=nav">Home, tracked</a>
<a href="/partners/other">Other partner</a>
<a href="/dead">Dead</a>
</body></html>`;

function listing(overrides = {}) {
  return {
    id: 'lst_test',
    url: LISTING_URL,
    type: 'partner_directory',
    name: 'Acme Sync',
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

function observation(facts, id = 'obs_1', overrides = {}) {
  return {
    id,
    listingId: 'lst_test',
    url: LISTING_URL,
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html',
    bytes: 1,
    contentHash: `${id}-hash`,
    facts,
    fetch: {
      mode: 'third-party',
      finalUrl: LISTING_URL,
      attempts: 1,
      redirects: [],
      durationMs: 1,
      userAgent: 't',
      respectRobots: true,
    },
    snapshotId: null,
    rawHtml: null,
    ...overrides,
  };
}

test('selfIdentities: the page, where it landed, and every hop are one identity each', () => {
  const obs = observation(extractFacts(PAGE, LISTING_URL), 'obs_1', {
    url: 'https://directory.example.com/partners/acme-sync',
    fetch: {
      mode: 'own-listing',
      finalUrl: 'https://www.directory.example.com/partners/acme-sync/',
      attempts: 1,
      redirects: ['https://directory.example.com/partners/acme-sync', 'https://www.directory.example.com/partners/acme-sync/'],
      durationMs: 1,
      userAgent: 't',
      respectRobots: true,
    },
  });
  const ids = selfIdentities(obs);
  // Three spellings of one page collapse to one identity.
  assert.equal(ids.size, 1, [...ids].join(' | '));
  assert.ok(ids.has('https://directory.example.com/partners/acme-sync'));
  assert.ok(!ids.has('https://directory.example.com/partners/other'));
});

test('engine: the page itself is not an outbound link — three spellings of "Home" spend no budget', async () => {
  const requested = [];
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url,
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: request.url === LISTING_URL ? PAGE : '<html><body>ok</body></html>',
          bytes: 10,
          fetchedAt: '2026-12-08T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    linkChecker: {
      name: 'spy',
      async check(urls) {
        requested.push(...urls);
        return urls.map((url) => ({ url, status: url.endsWith('/dead') ? 404 : 200, ok: !url.endsWith('/dead') }));
      },
    },
    linkBudget: 10,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  assert.deepEqual(requested.sort(), [
    'https://directory.example.com/dead',
    'https://directory.example.com/partners/other',
  ]);
  const check = result.health
    .find((s) => s.axis === 'content')
    .checks.find((c) => c.id === 'content.no-dead-links');
  assert.equal(check.ok, false, JSON.stringify(check));
  assert.equal(check.detail, '1 of 2 link(s) broken');
  assert.deepEqual(check.evidence.broken, [{ url: 'https://directory.example.com/dead', status: 404 }]);
});

test('engine: a budget of one is spent on a real target, not on the page', async () => {
  const requested = [];
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url,
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: request.url === LISTING_URL ? PAGE : '<html><body>ok</body></html>',
          bytes: 10,
          fetchedAt: '2026-12-08T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    linkChecker: {
      name: 'spy',
      async check(urls) {
        requested.push(...urls);
        return urls.map((url) => ({ url, status: 200, ok: true }));
      },
    },
    linkBudget: 1,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  assert.deepEqual(requested, ['https://directory.example.com/dead'], 'sorted links, self removed before the slice');
});

test('engine: a page that links only to itself reports an inapplicable check, not a pass and not “not enabled”', async () => {
  const PAGE_SELF_ONLY = `<!doctype html><html><head><title>Acme Sync</title>
<meta name="description" content="Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.">
</head><body><h1>Acme Sync</h1><a href="/partners/acme-sync">Home</a></body></html>`;
  const requested = [];
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url,
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: request.url === LISTING_URL ? PAGE_SELF_ONLY : '<html><body>ok</body></html>',
          bytes: 10,
          fetchedAt: '2026-12-08T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    linkChecker: {
      name: 'spy',
      async check(urls) {
        requested.push(...urls);
        return urls.map((url) => ({ url, status: 200, ok: true }));
      },
    },
    linkBudget: 5,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  assert.deepEqual(requested, [], 'the page is not re-fetched as its own link');
  const axis = result.health.find((s) => s.axis === 'content');
  const check = axis.checks.find((c) => c.id === 'content.no-dead-links');
  assert.equal(check.ok, null);
  assert.equal(check.detail, 'no outbound links to resolve: every link on the page is the page itself');
  assert.doesNotMatch(check.detail, /not enabled/);
  // The title said "inapplicable" and only the null was pinned; since the scorer reads an
  // unmarked null as missing evidence, the flag is the contract, not the null.
  assert.equal(check.inapplicable, true, 'nothing outbound to resolve is no input, not missing evidence');
  assert.equal(axis.status, 'healthy', 'the title, description and canonical were all measured');
});

test('engine: after a redirect, a link to the landing URL is still the page, not an outbound link', async () => {
  const requested = [];
  const start = 'http://directory.example.com/acme';
  const landed = 'https://www.directory.example.com/partners/acme-sync';
  const PAGE_AFTER = `<!doctype html><html><head><title>Acme Sync</title>
<meta name="description" content="Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.">
</head><body><h1>Acme Sync</h1>
<a href="${landed}/">Home</a><a href="/partners/other">Other</a></body></html>`;
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url === start ? landed : request.url,
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: request.url === start ? PAGE_AFTER : '<html><body>ok</body></html>',
          bytes: 10,
          fetchedAt: '2026-12-08T00:00:00.000Z',
          durationMs: 1,
          redirects: request.url === start ? [start, landed] : [],
          attempts: 1,
        };
      },
    },
    linkChecker: {
      name: 'spy',
      async check(urls) {
        requested.push(...urls);
        return urls.map((url) => ({ url, status: 200, ok: true }));
      },
    },
    linkBudget: 5,
    fetchMode: 'own-listing',
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  await engine.importUrls([start], { ownerId: 'owner-1' });
  assert.deepEqual(requested, ['https://directory.example.com/partners/other'], requested.join(', '));
});

test('CLI end to end: --check-links does not fetch the page it is checking, and a dead link is not hidden', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presencekit-selflink-'));
  const log = [];
  const server = http.createServer((req, res) => {
    log.push(req.url);
    if (req.url === '/robots.txt') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><title>Acme</title></head><body><h1>Acme</h1>
        <a href="/">Home</a><a href="/b">B</a><a href="/dead">Dead</a></body></html>`);
      return;
    }
    if (req.url === '/b') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>ok</body></html>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><body>nope</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;

  try {
    const child = spawn(
      process.execPath,
      [CLI, 'import', url, '--store', `fs:${dir}/store`, '--check-links', '2', '--min-interval', '0'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0, out);
    assert.match(out, /1 ok, 0 error\(s\)/);

    const pageFetches = log.filter((u) => u === '/');
    assert.deepEqual(pageFetches, ['/'], `the page must be fetched once, got ${log.join(', ')}`);
    assert.deepEqual(log.filter((u) => u === '/b' || u === '/dead').sort(), ['/b', '/dead'], log.join(', '));

    const healthDir = path.join(dir, 'store', 'health');
    const rows = fs
      .readFileSync(path.join(healthDir, fs.readdirSync(healthDir)[0]), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const check = rows
      .find((r) => r.axis === 'content')
      .checks.find((c) => c.id === 'content.no-dead-links');
    assert.equal(check.ok, false, JSON.stringify(check));
    assert.equal(check.detail, '1 of 2 link(s) broken');
    assert.deepEqual(check.evidence.broken.map((b) => b.url), [`http://127.0.0.1:${port}/dead`]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
