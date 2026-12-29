/**
 * A link the HTTP checker cannot resolve is not a broken link.
 *
 * `absoluteUrl` drops `mailto:`/`tel:`/`javascript:`/`data:`/`#` but keeps any other absolute
 * scheme, so `ftp://…` lands in `facts.links` — a fact about what the page wrote. The link checker
 * speaks HTTP, and `resolveLinks` handed it every candidate: an FTP link became a request that could
 * only answer `status: null`, was counted in the "N of M broken (1 unreachable)" sentence, and —
 * because it was filtered *after* the budget slice — could take the one slot a genuinely dead HTTP
 * link needed. These tests pin the split: facts keep the link, the checker never sees it, and the
 * health row names it beside the result instead of inside it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryStore, PresenceEngine, extractFacts } from '../dist/index.js';

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const HEAD = `<head><title>Acme Sync</title>
<meta name="description" content="Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.">
</head><body><h1>Acme Sync</h1>`;

function page(body) {
  return `<!doctype html><html>${HEAD}${body}</body></html>`;
}

function fetcherFor(body) {
  return {
    async fetch(request) {
      return {
        url: request.url,
        finalUrl: request.url,
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: request.url === LISTING_URL ? body : '<html><body>ok</body></html>',
        bytes: 10,
        fetchedAt: '2026-12-08T00:00:00.000Z',
        durationMs: 1,
        redirects: [],
        attempts: 1,
      };
    },
  };
}

function spy(statusFor = () => 200, into = []) {
  return {
    requested: into,
    checker: {
      name: 'spy',
      async check(urls) {
        into.push(...urls);
        return urls.map((url) => ({ url, status: statusFor(url), ok: statusFor(url) < 400 }));
      },
    },
  };
}

function deadLinkCheck(result) {
  return result.health.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
}

test('a non-http absolute link is still a fact — extraction keeps what the page wrote', () => {
  const facts = extractFacts(
    page('<a href="ftp://directory.example.com/pub/price-list.pdf">Price list</a><a href="mailto:hi@example.com">Mail</a>'),
    LISTING_URL,
  );
  assert.deepEqual(facts.links, ['ftp://directory.example.com/pub/price-list.pdf'], 'the FTP link is a fact');
  assert.equal(facts.links.length, 1, 'mailto: stays dropped, as it always was');
});

test('engine: a same-host FTP link does not spend the link budget — the dead HTTP link is checked instead', async () => {
  const body = page(
    '<a href="ftp://directory.example.com/pub/price-list.pdf">Price list</a><a href="https://directory.example.com/dead">Contact</a>',
  );
  const { requested, checker } = spy((url) => (url.endsWith('/dead') ? 404 : 200));
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(body),
    linkChecker: checker,
    linkBudget: 1,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });

  assert.deepEqual(requested, ['https://directory.example.com/dead'], `checker got ${requested.join(', ')}`);
  assert.ok(requested.every((u) => u.startsWith('http')), 'the HTTP checker is never handed a non-http URL');

  const check = deadLinkCheck(result);
  assert.equal(check.ok, false, JSON.stringify(check));
  assert.equal(check.detail, '1 of 1 link(s) broken, 1 link(s) not checkable over HTTP');
  assert.deepEqual(check.evidence.broken, [{ url: 'https://directory.example.com/dead', status: 404 }]);
  assert.deepEqual(check.evidence.uncheckable, ['ftp://directory.example.com/pub/price-list.pdf']);
});

test('engine: a page whose only outbound link is uncheckable is neither a pass nor a failure', async () => {
  const body = page('<a href="ftp://directory.example.com/pub/price-list.pdf">Price list</a>');
  const { requested, checker } = spy();
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(body),
    linkChecker: checker,
    linkBudget: 5,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });

  assert.deepEqual(requested, [], 'nothing was fetched, so nothing may be called broken');
  const check = deadLinkCheck(result);
  assert.equal(check.ok, null, JSON.stringify(check));
  assert.equal(check.detail, 'no outbound link is checkable over HTTP: 1 link(s) use a scheme other than http(s)');
  assert.deepEqual(check.evidence.uncheckable, ['ftp://directory.example.com/pub/price-list.pdf']);
  assert.equal(check.evidence.checked, 0);
});

test('engine: a live HTTP link beside an uncheckable one reads resolved, with the skip named', async () => {
  const body = page(
    '<a href="https://directory.example.com/ok">OK</a><a href="ftp://directory.example.com/pub/price-list.pdf">Price list</a>',
  );
  const { requested, checker } = spy();
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(body),
    linkChecker: checker,
    linkBudget: 5,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });

  assert.deepEqual(requested, ['https://directory.example.com/ok']);
  const check = deadLinkCheck(result);
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.equal(check.detail, '1 outbound link(s) resolved, 1 link(s) not checkable over HTTP');
});

test('CLI end to end: --check-links 1 spends its slot on the HTTP link, and names the FTP one as not checkable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presencekit-link-scheme-'));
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
      res.end(
        page('<a href="ftp://files.example.com/pub/price-list.pdf">Price list</a><a href="/dead">Contact</a>'),
      );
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
      [CLI, 'import', url, '--store', `fs:${dir}/store`, '--check-links', '1', '--link-scope', 'all', '--min-interval', '0'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 0, out);
    assert.match(out, /1 ok, 0 error\(s\)/);

    assert.deepEqual(log, ['/robots.txt', '/', '/dead'], `fixture saw ${log.join(', ')}`);

    const healthDir = path.join(dir, 'store', 'health');
    const rows = fs
      .readFileSync(path.join(healthDir, fs.readdirSync(healthDir)[0]), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const check = rows.find((r) => r.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
    assert.equal(check.ok, false, JSON.stringify(check));
    assert.equal(check.detail, '1 of 1 link(s) broken, 1 link(s) not checkable over HTTP');
    assert.deepEqual(check.evidence.broken.map((b) => b.url), [`http://127.0.0.1:${port}/dead`]);
    assert.deepEqual(check.evidence.uncheckable, ['ftp://files.example.com/pub/price-list.pdf']);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
