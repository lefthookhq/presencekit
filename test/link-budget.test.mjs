/**
 * A link budget is a sample, and a sample is not the page.
 *
 * `resolveLinks` sliced the checkable outbound links to the budget and handed only those to
 * `computeHealth`, so the row's denominator was the sample. Measured on the built CLI against a real
 * http fixture: a page with four outbound links, one of them a 404, checked with `--check-links 2`
 * read `content: healthy (100)` and `content.no-dead-links: ok: true, "2 outbound link(s)
 * resolved"` — the dead link was never requested, and nothing in the row, the axis or its evidence
 * said two links had gone unread.
 *
 * A link the budget left unread is like a link robots.txt refused: never requested, so neither
 * resolved nor broken. The row now counts it in the denominator, names it in `evidence.unchecked`,
 * and — because "no dead links" is a claim about *every* link — stays `ok: null` when the sample
 * read clean. A confirmed broken link inside the budget is still `ok: false`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryStore, PresenceEngine, computeHealth } from '../dist/index.js';

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const HEAD = `<head><title>Acme Sync</title>
<meta name="description" content="Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.">
</head><body><h1>Acme Sync</h1>`;

function page(body) {
  return `<!doctype html><html>${HEAD}${body}</body></html>`;
}

/** Four same-host outbound links; the 404 is `/zz-dead`, which sorts last in `facts.links`. */
const FOUR_LINKS = page(
  '<a href="/ok-1">one</a><a href="/ok-2">two</a><a href="/ok-3">three</a><a href="/zz-dead">four</a>',
);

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
        fetchedAt: '2026-12-13T00:00:00.000Z',
        durationMs: 1,
        redirects: [],
        attempts: 1,
      };
    },
  };
}

function spy(statusFor = () => 200) {
  const requested = [];
  return {
    requested,
    checker: {
      name: 'spy',
      async check(urls) {
        requested.push(...urls);
        return urls.map((url) => ({ url, status: statusFor(url), ok: statusFor(url) < 400 }));
      },
    },
  };
}

function deadLinkRow(result) {
  return result.health.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
}

async function run(body, checker, budget) {
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(body),
    linkChecker: checker,
    linkBudget: budget,
    linkScope: 'all',
    now: () => new Date('2026-12-13T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  return result;
}

test('engine: the dead link past the budget is not called resolved, and the sample is named', async () => {
  const { requested, checker } = spy((url) => (url.endsWith('/zz-dead') ? 404 : 200));
  const result = await run(FOUR_LINKS, checker, 2);

  assert.equal(requested.length, 2, `budget respected: ${requested.join(', ')}`);
  assert.ok(!requested.some((u) => u.endsWith('/zz-dead')), 'the dead link was never requested');

  const row = deadLinkRow(result);
  assert.equal(row.ok, null, JSON.stringify(row));
  assert.equal(
    row.detail,
    '2 of 4 outbound link(s) checked, 2 not checked (link budget): no dead link among those read',
  );
  assert.equal(row.evidence.checked, 2);
  assert.deepEqual(row.evidence.unchecked, [
    'https://directory.example.com/ok-3',
    'https://directory.example.com/zz-dead',
  ]);
});

test('engine: no row claims the sample was the page — the link row is an unknown, not a pass', async () => {
  const { checker } = spy();
  const result = await run(FOUR_LINKS, checker, 2);
  const content = result.health.find((s) => s.axis === 'content');
  // `ok: null` rows are excluded from the axis score (the model `canonical-matches` and
  // `approved-copy` already follow), so the axis can still read healthy over what it measured — the
  // claim that must not be made is the row's, and it is not.
  const row = content.checks.find((c) => c.id === 'content.no-dead-links');
  assert.equal(row.ok, null, JSON.stringify(row));
  assert.ok(
    !content.checks.some((c) => c.id === 'content.no-dead-links' && c.ok === true),
    'the link row never reads `ok: true` on a partial sample',
  );
});

test('engine: a broken link inside the budget counts against the whole page and names the rest', async () => {
  const { requested, checker } = spy((url) => (url.endsWith('/ok-2') ? 404 : 200));
  const result = await run(FOUR_LINKS, checker, 2);

  assert.deepEqual(requested, [
    'https://directory.example.com/ok-1',
    'https://directory.example.com/ok-2',
  ]);
  const row = deadLinkRow(result);
  assert.equal(row.ok, false, JSON.stringify(row));
  assert.equal(row.detail, '1 of 4 link(s) broken, 2 not checked (link budget)');
  assert.deepEqual(row.evidence.broken, [{ url: 'https://directory.example.com/ok-2', status: 404 }]);
});

test('engine: when the budget covers every link the sentence is byte-identical to before', async () => {
  const { requested, checker } = spy();
  const result = await run(FOUR_LINKS, checker, 10);

  assert.equal(requested.length, 4);
  const row = deadLinkRow(result);
  assert.equal(row.ok, true, JSON.stringify(row));
  assert.equal(row.detail, '4 outbound link(s) resolved');
  assert.deepEqual(row.evidence.unchecked, []);
});

test('engine: a checker that answers fewer URLs than it was given leaves the rest unread, not resolved', async () => {
  const requested = [];
  const checker = {
    name: 'partial',
    async check(urls) {
      requested.push(...urls);
      // A checker that silently truncates: it answered one of the two it was handed.
      return urls.slice(0, 1).map((url) => ({ url, status: 200, ok: true }));
    },
  };
  const result = await run(FOUR_LINKS, checker, 2);

  assert.equal(requested.length, 2);
  const row = deadLinkRow(result);
  assert.equal(row.ok, null, JSON.stringify(row));
  assert.equal(row.detail, '1 of 4 outbound link(s) checked, 3 not checked (link budget): no dead link among those read');
  assert.equal(row.evidence.unchecked.length, 3);
});

test('health: links plus linksUnchecked is a sample; links plus an empty list is the page', () => {
  const observation = {
    id: 'obs_1',
    listingId: 'lst_test',
    url: LISTING_URL,
    fetchedAt: '2026-12-13T00:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html',
    bytes: 10,
    contentHash: 'h',
    facts: {
      title: 'Acme Sync',
      name: 'Acme Sync',
      description: 'Acme Sync is a partner directory listing with a long enough description to pass the floor.',
      canonical: null,
      categories: [],
      claims: [],
      headings: [],
      links: ['https://directory.example.com/a', 'https://directory.example.com/b'],
      images: [],
      jsonLdTypes: [],
    },
    fetch: {
      mode: 'third-party',
      finalUrl: LISTING_URL,
      attempts: 1,
      redirects: [],
      durationMs: 1,
      userAgent: 'test',
      respectRobots: true,
    },
    snapshotId: null,
    rawHtml: null,
  };
  const listing = {
    id: 'lst_test',
    url: LISTING_URL,
    ownerId: 'owner-1',
    type: 'partner_directory',
    status: 'verified',
    claimState: 'claimable',
    safety: 'unreviewed',
    name: 'Acme Sync',
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
  };
  const links = [
    { url: 'https://directory.example.com/a', status: 200, ok: true },
    { url: 'https://directory.example.com/b', status: 200, ok: true },
  ];
  const rowFor = (extra) =>
    computeHealth({ listing, observation, links, now: () => new Date('2026-12-13T12:00:00.000Z'), ...extra })
      .find((s) => s.axis === 'content')
      .checks.find((c) => c.id === 'content.no-dead-links');

  const partial = rowFor({ linksUnchecked: ['https://directory.example.com/c'] });
  assert.equal(partial.ok, null, JSON.stringify(partial));
  assert.equal(
    partial.detail,
    '2 of 3 outbound link(s) checked, 1 not checked (link budget): no dead link among those read',
  );

  const whole = rowFor({ linksUnchecked: [] });
  assert.equal(whole.ok, true, JSON.stringify(whole));
  assert.equal(whole.detail, '2 outbound link(s) resolved');
});

test('engine: uncheckable and budget-skipped links are both named, in that order', async () => {
  const body = page(
    '<a href="https://directory.example.com/ok-1">one</a><a href="ftp://directory.example.com/list.pdf">pdf</a><a href="https://directory.example.com/ok-2">two</a><a href="https://directory.example.com/ok-3">three</a>',
  );
  const { requested, checker } = spy();
  const result = await run(body, checker, 1);

  assert.deepEqual(requested, ['https://directory.example.com/ok-1']);
  const row = deadLinkRow(result);
  assert.equal(row.ok, null, JSON.stringify(row));
  assert.equal(
    row.detail,
    '1 of 3 outbound link(s) checked, 2 not checked (link budget): no dead link among those read, 1 link(s) not checkable over HTTP',
  );
  assert.deepEqual(row.evidence.unchecked, [
    'https://directory.example.com/ok-2',
    'https://directory.example.com/ok-3',
  ]);
  assert.deepEqual(row.evidence.uncheckable, ['ftp://directory.example.com/list.pdf']);
});

test('CLI end to end: --check-links 2 on a four-link page cannot read healthy, and a bigger budget finds the 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presencekit-link-budget-'));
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
        page('<a href="/ok-1">one</a><a href="/ok-2">two</a><a href="/ok-3">three</a><a href="/zz-dead">four</a>'),
      );
      return;
    }
    if (req.url === '/zz-dead') {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<html><body>gone</body></html>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>ok</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;

  function runCli(budget) {
    return new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [CLI, 'import', url, '--store', `fs:${dir}/store-${budget}`, '--check-links', String(budget), '--link-scope', 'all', '--min-interval', '0'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('exit', (code) => resolve({ code, out }));
    });
  }

  function rowFor(store) {
    const healthDir = path.join(dir, store, 'health');
    const rows = fs
      .readFileSync(path.join(healthDir, fs.readdirSync(healthDir)[0]), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    return rows.find((r) => r.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
  }

  try {
    log.length = 0;
    const small = await runCli(2);
    assert.equal(small.code, 0, small.out);
    assert.ok(!log.includes('/zz-dead'), `the fixture saw ${log.join(', ')} — the dead link must not be fetched`);

    const partial = rowFor('store-2');
    assert.equal(partial.ok, null, JSON.stringify(partial));
    assert.equal(
      partial.detail,
      '2 of 4 outbound link(s) checked, 2 not checked (link budget): no dead link among those read',
    );
    assert.ok(partial.evidence.unchecked.some((u) => u.endsWith('/zz-dead')), JSON.stringify(partial.evidence));

    log.length = 0;
    const big = await runCli(8);
    assert.equal(big.code, 0, big.out);
    assert.deepEqual(log, ['/robots.txt', '/', '/ok-1', '/ok-2', '/ok-3', '/zz-dead'], `fixture saw ${log.join(', ')}`);

    const full = rowFor('store-8');
    assert.equal(full.ok, false, JSON.stringify(full));
    assert.equal(full.detail, '1 of 4 link(s) broken');
    assert.deepEqual(full.evidence.broken.map((b) => b.url), [`${url}zz-dead`]);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a checker that returns nothing preserves unread link evidence', async () => {
  const row = deadLinkRow(await run(FOUR_LINKS, { name: 'empty', async check() { return []; } }, 4));
  assert.equal(row.ok, null, JSON.stringify(row));
  assert.equal(row.evidence.checked, 0);
  assert.equal(row.evidence.unchecked.length, 3);
  assert.match(row.detail, /read 0 of 4/);
});
