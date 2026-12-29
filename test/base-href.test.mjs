import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryStore, PresenceEngine, documentBase, extractFacts } from '../dist/index.js';

const PAGE_URL = 'https://directory.example.com/partners/acme-sync';

const base = (href) => `<!doctype html><html><head><base ${href}><title>Acme Sync</title></head><body><h1>Acme Sync</h1></body></html>`;

test('documentBase: the first <base href> wins, relative to the page, the way a browser decides it', () => {
  assert.equal(
    documentBase(base('href="https://cdn.example.com/site/"'), PAGE_URL),
    'https://cdn.example.com/site/',
  );
  assert.equal(
    documentBase(`<html><head><base href="/sub/">${'<base href="/other/">'}</head></html>`, PAGE_URL),
    'https://directory.example.com/sub/',
    'the first base element with an href is the document base; later ones say nothing',
  );
  assert.equal(
    documentBase(`<html><head><base href="../assets/"></head></html>`, PAGE_URL),
    'https://directory.example.com/assets/',
  );
});

test('documentBase: a <base> that says nothing about URLs leaves the page URL in place', () => {
  assert.equal(documentBase('<html><head><base target="_blank"></head></html>', PAGE_URL), PAGE_URL);
  assert.equal(documentBase('<html><head></head></html>', PAGE_URL), PAGE_URL);
  assert.equal(documentBase(base('href="http://[::1"'), PAGE_URL), PAGE_URL, 'a base that does not parse is not a base');
  assert.equal(documentBase(base('href="ftp://files.example.com/"'), PAGE_URL), PAGE_URL, 'the kernel fetches http(s) only');
});

test('extractFacts: relative links and the canonical resolve against <base href>, not the page path', () => {
  const html = `<!doctype html><html><head>
<base href="https://cdn.example.com/site/">
<title>Acme Partners</title>
<link rel="canonical" href="/acme">
<meta property="og:image" content="img/hero.png">
<meta name="description" content="Acme is the leading partner platform for teams that build integrations.">
</head><body><h1>Acme</h1><a href="/partners">Partners</a><a href="docs/start">Docs</a></body></html>`;
  const facts = extractFacts(html, PAGE_URL);
  assert.equal(facts.canonical, 'https://cdn.example.com/acme');
  assert.deepEqual(facts.links, [
    'https://cdn.example.com/partners',
    'https://cdn.example.com/site/docs/start',
  ]);
  assert.deepEqual(facts.images, ['https://cdn.example.com/site/img/hero.png']);
});

test('extractFacts: an explicit baseUrl still wins over a <base href> in the document', () => {
  const html = `<!doctype html><html><head><base href="https://cdn.example.com/"><title>T</title></head>
<body><a href="/x">x</a></body></html>`;
  const facts = extractFacts(html, PAGE_URL, { baseUrl: 'https://caller.example/root/' });
  assert.deepEqual(facts.links, ['https://caller.example/x']);
});

test('engine: the listing stores the link the page declares, not the pinned host’s copy of it', async () => {
  const reported = [];
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url,
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: `<html><head><base href="https://cdn.example.com/site/"><title>Acme Sync</title>
<meta name="description" content="Acme Sync is a partner directory listing with a long enough description to pass the readability floor.">
</head><body><h1>Acme Sync</h1><a href="/partners">Partners</a></body></html>`,
          bytes: 10,
          fetchedAt: '2026-12-11T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    linkChecker: {
      name: 'spy',
      async check(urls) {
        reported.push(...urls);
        return urls.map((url) => ({ url, status: 200, ok: true }));
      },
    },
    linkBudget: 5,
    linkScope: 'all',
    now: () => new Date('2026-12-11T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([PAGE_URL], { ownerId: 'owner-1' });
  assert.deepEqual(reported, ['https://cdn.example.com/partners']);
  assert.deepEqual(result.observation?.facts.links, ['https://cdn.example.com/partners']);
});

test('CLI end to end: a dead link behind <base href> is broken, not hidden on the pinned host', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presencekit-base-'));
  const log = [];
  const srv = (handler) =>
    new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        log.push(`${req.socket.localPort}${req.url}`);
        handler(req, res);
      });
      server.listen(0, '127.0.0.1', () => resolve(server));
    });

  // The origin the page's <base href> names. Its /partners is genuinely dead.
  const dead = await srv((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200);
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<html><body>gone</body></html>');
  });
  const deadPort = dead.address().port;

  // The pinned page. Its own /partners is alive — but the page does not point there.
  const pinned = await srv((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200);
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><head><base href="http://127.0.0.1:${deadPort}/">
<title>Acme Partners</title>
<meta name="description" content="Acme is the leading partner platform for teams that build integrations.">
</head><body><h1>Acme</h1><a href="/partners">Partners</a></body></html>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>a page the listing does not link to</body></html>');
  });
  const pinnedPort = pinned.address().port;
  const url = `http://127.0.0.1:${pinnedPort}/page`;
  const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

  try {
    const child = spawn(
      process.execPath,
      [CLI, 'import', url, '--store', `fs:${dir}/store`, '--check-links', '2', '--link-scope', 'all', '--min-interval', '0'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0, out);

    assert.deepEqual(log.filter((line) => line === `${deadPort}/partners`), [`${deadPort}/partners`], `the declared target must be fetched: ${log.join(', ')}`);
    assert.deepEqual(log.filter((line) => line === `${pinnedPort}/partners`), [], `the pinned host's same-path page must never be fetched: ${log.join(', ')}`);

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
    assert.equal(check.detail, '1 of 1 link(s) broken');
    assert.deepEqual(check.evidence.broken, [{ url: `http://127.0.0.1:${deadPort}/partners`, status: 404 }]);
  } finally {
    pinned.close();
    dead.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
