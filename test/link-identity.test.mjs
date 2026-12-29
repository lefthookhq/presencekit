import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  MemoryStore,
  PresenceEngine,
  extractFacts,
  computeHealth,
  diffFacts,
  urlIdentity,
} from '../dist/index.js';
import { PAGE_V1 } from './helpers/fixtures.mjs';

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const PAGE = `<!doctype html><html><head><title>Acme Sync</title>
<meta name="description" content="Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.">
</head><body><h1>Acme Sync</h1>
<a href="/a">plain</a>
<a href="/a/">trailing slash</a>
<a href="/a?utm_source=homepage">tracked</a>
<a href="https://www.directory.example.com/a#fragment">www and fragment</a>
<a href="/dead">dead</a>
<a href="/dead?utm_source=homepage">dead, spelled again</a>
<img src="/logo.png?utm_campaign=spring" alt="logo">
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

function observation(facts, id = 'obs_1') {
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
    fetch: { mode: 'third-party', finalUrl: LISTING_URL, attempts: 1, redirects: [], durationMs: 1, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

test('urlIdentity: one target written four ways is one identity, and a distinct target stays distinct', () => {
  const ways = [
    'https://directory.example.com/a',
    'https://directory.example.com/a/',
    'https://directory.example.com/a?utm_source=homepage&utm_medium=email',
    'https://www.directory.example.com/a#section',
  ];
  assert.equal(new Set(ways.map(urlIdentity)).size, 1, ways.map(urlIdentity).join(' | '));
  assert.notEqual(urlIdentity('https://directory.example.com/a'), urlIdentity('https://directory.example.com/b'));
  // A query parameter that is not tracking is part of the address.
  assert.notEqual(urlIdentity('https://directory.example.com/a?page=2'), urlIdentity('https://directory.example.com/a'));
  // An unparsable value is still a value.
  assert.equal(urlIdentity(' data:image/png;base64,AAAA '), 'data:image/png;base64,AAAA');
});

test('extractFacts: links and images are stored as one entry per target, not per spelling', () => {
  const facts = extractFacts(PAGE, LISTING_URL);
  const links = facts.links.filter((l) => l.endsWith('/a') || l.endsWith('/dead'));
  assert.deepEqual(links, [
    'https://directory.example.com/a',
    'https://directory.example.com/dead',
  ]);
  assert.deepEqual(facts.images, ['https://directory.example.com/logo.png']);
});

test('engine: the link checker is asked once per target', async () => {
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
    linkBudget: 10,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  assert.deepEqual(requested.sort(), [
    'https://directory.example.com/a',
    'https://directory.example.com/dead',
  ]);
  const check = result.health
    .find((s) => s.axis === 'content')
    .checks.find((c) => c.id === 'content.no-dead-links');
  assert.equal(check.ok, true);
  assert.match(check.detail, /2 outbound link\(s\) resolved/);
});

test('health: one dead target spelled twice is one broken link, not two', () => {
  const facts = extractFacts(PAGE, LISTING_URL);
  const scores = computeHealth({
    listing: listing(),
    observation: observation(facts),
    links: facts.links.map((url) => ({ url, status: url.endsWith('/dead') ? 404 : 200, ok: !url.endsWith('/dead') })),
  });
  const check = scores.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
  assert.equal(check.detail, '1 of 2 link(s) broken');
  assert.equal(check.evidence.broken.length, 1);
});

test('drift: an observation stored before this rule (raw spellings) is not drift against a normalized one', () => {
  const raw = extractFacts(PAGE, LISTING_URL);
  // What an older kernel wrote: the same four spellings, plus a tracked image URL.
  const previous = {
    ...raw,
    links: [
      'https://directory.example.com/a',
      'https://directory.example.com/a/',
      'https://directory.example.com/a?utm_source=homepage',
      'https://www.directory.example.com/a#fragment',
      'https://directory.example.com/dead',
      'https://directory.example.com/dead?utm_source=homepage',
    ],
    images: ['https://directory.example.com/logo.png?utm_campaign=spring'],
  };
  const next = { ...raw, images: ['https://directory.example.com/logo.png?utm_medium=email'] };
  const changes = diffFacts(observation(previous), observation(next, 'obs_2'));
  const linkish = changes.filter((c) => c.field === 'links' || c.field === 'images');
  assert.deepEqual(linkish, [], `tracking-parameter churn must not be drift: ${JSON.stringify(linkish)}`);
});

test('drift: a genuinely removed link is still material', () => {
  const before = extractFacts(PAGE, LISTING_URL);
  const after = { ...before, links: before.links.filter((l) => l !== 'https://directory.example.com/a') };
  const change = diffFacts(observation(before), observation(after, 'obs_2')).find((c) => c.field === 'links');
  assert.ok(change, 'removing a target is drift');
  assert.equal(change.severity, 'material');
  assert.equal(change.kind, 'removed');
});

test('CLI end to end: four spellings of one target and two of another are two requests, and the check says one broken', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presencekit-links-'));
  const log = [];
  const server = http.createServer((req, res) => {
    log.push(req.url);
    if (req.url === '/robots.txt') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.url === '/listing') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE);
      return;
    }
    if (req.url.startsWith('/a')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>ok</body></html>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><body>nope</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/listing`;

  try {
    const child = spawn(
      process.execPath,
      [CLI, 'import', url, '--store', `fs:${dir}/store`, '--check-links', '10', '--min-interval', '0'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0, out);
    assert.match(out, /1 ok, 0 error\(s\)/);

    const linkRequests = log.filter((u) => u.startsWith('/a') || u.startsWith('/dead'));
    assert.deepEqual(linkRequests, ['/a', '/dead'], `one request per target, got ${linkRequests.join(', ')}`);

    const healthDir = path.join(dir, 'store', 'health');
    const rows = fs
      .readFileSync(path.join(healthDir, fs.readdirSync(healthDir)[0]), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const check = rows
      .find((r) => r.axis === 'content')
      .checks.find((c) => c.id === 'content.no-dead-links');
    assert.equal(check.detail, '1 of 2 link(s) broken', JSON.stringify(check));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
