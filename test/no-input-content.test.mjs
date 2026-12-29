/**
 * A page with nothing to check is not a page we could not see.
 *
 * `scoreAxis` refuses to call an axis `healthy` while a check is `ok: null` unless the check is
 * marked `inapplicable` (the rule that keeps a sample from passing as the page). Two content rows
 * mean "there was no input for this rule" and were never marked, so a *fully measured* page could no
 * longer grade its content axis. Measured on the built CLI against a real http fixture:
 *
 *   page  — title, 101-char description, one outbound link (resolved, budget 5), no canonical
 *           `content: unknown`   – content.canonical-matches   no canonical link on the page
 *   page  — canonical present, no anchors at all
 *           `content: unknown`   – content.no-dead-links      no outbound links to resolve: every
 *                                                              link on the page is the page itself
 *
 * Every other row on both pages had been measured. Absence of input is not absence of evidence.
 *
 * Now both rows carry `inapplicable: true` in exactly those cases and the axis is graded over what it
 * had. The distinction the scorer depends on is kept: a budget that left links unread, a checker that
 * answered nothing while links existed, and a page whose only links are not http(s) all stay
 * `ok: null` without `inapplicable` — the axis reads `unknown`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryStore, PresenceEngine } from '../dist/index.js';

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
const DESCRIPTION =
  'Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.';

function page({ canonical = null, body = '' } = {}) {
  return `<!doctype html><html><head><title>Acme Sync</title>
<meta name="description" content="${DESCRIPTION}">
${canonical === null ? '' : `<link rel="canonical" href="${canonical}">`}
</head><body><h1>Acme Sync</h1><p>${DESCRIPTION}</p>${body}</body></html>`;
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
        fetchedAt: '2026-12-13T00:00:00.000Z',
        durationMs: 1,
        redirects: [],
        attempts: 1,
      };
    },
  };
}

function spy(respond = (urls) => urls.map((url) => ({ url, status: 200, ok: true }))) {
  const requested = [];
  return {
    requested,
    checker: {
      name: 'spy',
      async check(urls) {
        requested.push(...urls);
        return respond(urls);
      },
    },
  };
}

async function importPage(body, { checker, budget = 5, scope = 'all' } = {}) {
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(body),
    ...(checker ? { linkChecker: checker } : {}),
    ...(checker ? { linkBudget: budget, linkScope: scope } : {}),
    now: () => new Date('2026-12-13T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  return result;
}

const content = (result) => result.health.find((s) => s.axis === 'content');
const row = (result, id) => content(result).checks.find((c) => c.id === id);

const ONE_LINK = page({ body: '<a href="/partners">Our partners</a>' });

test('engine: a page with no canonical link still grades its content axis', async () => {
  const { checker, requested } = spy();
  const result = await importPage(ONE_LINK, { checker });

  assert.deepEqual(requested, ['https://directory.example.com/partners'], 'the one outbound link was read');

  const canonical = row(result, 'content.canonical-matches');
  assert.equal(canonical.ok, null, 'there is no canonical to compare, so the row is not a pass');
  assert.equal(canonical.inapplicable, true, 'and it is not evidence that was missing either');
  assert.equal(
    canonical.detail,
    'no canonical link on the page, so there is nothing to compare with the pinned URL',
  );

  const links = row(result, 'content.no-dead-links');
  assert.equal(links.ok, true, JSON.stringify(links));

  assert.equal(content(result).status, 'healthy', JSON.stringify(content(result).checks));
  assert.equal(content(result).score, 100);
});

test('engine: a page with no outbound links still grades its content axis', async () => {
  const { checker, requested } = spy();
  const result = await importPage(page({ canonical: LISTING_URL }), { checker });

  assert.deepEqual(requested, [], 'nothing to request');

  const links = row(result, 'content.no-dead-links');
  assert.equal(links.ok, null, 'a self-only page did not resolve anything, so the row is not a pass');
  assert.equal(links.inapplicable, true, 'there was no outbound link to resolve — nothing to measure');
  assert.equal(links.detail, 'no outbound links to resolve: every link on the page is the page itself');

  assert.equal(content(result).status, 'healthy', JSON.stringify(content(result).checks));
});

test('engine: a budget that leaves links unread still makes the axis unknown, not healthy', async () => {
  const body = page({
    body: '<a href="/a">a</a><a href="/b">b</a><a href="/c">c</a><a href="/d">d</a>',
  });
  const { checker } = spy();
  const result = await importPage(body, { checker, budget: 2 });

  const links = row(result, 'content.no-dead-links');
  assert.equal(links.ok, null);
  assert.notEqual(links.inapplicable, true, 'a sample was requested; it is not inapplicable');
  assert.equal(content(result).status, 'unknown', 'the sample outranks the absent canonical');
  assert.equal(content(result).score, null);
});

test('engine: a checker that answered nothing while links existed is unmeasured, not inapplicable', async () => {
  const { checker } = spy(() => []);
  const result = await importPage(ONE_LINK, { checker });

  const links = row(result, 'content.no-dead-links');
  assert.equal(links.ok, null);
  assert.notEqual(links.inapplicable, true);
  assert.match(links.detail, /link resolution read 0 of 1 outbound link\(s\)/);
  assert.equal(content(result).status, 'unknown');
});

test('engine: a page whose only links are not http(s) is unmeasured, not inapplicable', async () => {
  const body = page({ body: '<a href="ftp://files.acme.example/pub">downloads</a>' });
  const { checker, requested } = spy();
  const result = await importPage(body, { checker });

  assert.deepEqual(requested, [], 'an ftp link is never requested over HTTP');
  const links = row(result, 'content.no-dead-links');
  assert.equal(links.ok, null);
  assert.notEqual(links.inapplicable, true, 'links existed; none could be checked — that is not "no input"');
  assert.equal(content(result).status, 'unknown', JSON.stringify(content(result).checks));
});

test('engine: no checker, no canonical and no links is still a healthy, fully graded content axis', async () => {
  const result = await importPage(page()); // no canonical, no anchors, no LinkChecker
  const axis = content(result);
  assert.equal(axis.status, 'healthy', JSON.stringify(axis.checks));
  for (const check of axis.checks.filter((c) => c.ok === null)) {
    assert.equal(check.inapplicable, true, `${check.id}: ${check.detail}`);
  }
});

test('health: a canonical that does not match the pin still fails — inapplicable is not a blanket', async () => {
  const body = page({ canonical: 'https://elsewhere.example.com/acme-sync', body: '<a href="/x">x</a>' });
  const { checker } = spy();
  const result = await importPage(body, { checker });

  const canonical = row(result, 'content.canonical-matches');
  assert.equal(canonical.ok, false);
  assert.notEqual(canonical.inapplicable, true);
  assert.equal(content(result).status, 'degraded', 'one of six weight-2 rows failed');
});

/** A real http fixture with two outbound links, driven through the built CLI. */
async function withFixture(fn) {
  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.url !== '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Partners</title>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page({ body: '<a href="/partners">Our partners</a><a href="/press">Press</a>' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    server.close();
  }
}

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

test('CLI: a page with no canonical reads content:healthy at a budget that covers its links', async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'input-content-cli-'));
  await withFixture(async (base) => {
    const url = `${base}/page`;
    const imported = await cli([
      'import', url, '--store', `fs:${store}`, '--owner', 'local', '--type', 'partner_directory',
      '--check-links', '5',
    ]);
    assert.equal(imported.code, 0, imported.err);
    assert.match(imported.out, /content:healthy\(100\)/, imported.out);

    const shown = await cli(['show', '--store', `fs:${store}`, '--owner', 'local', url]);
    assert.match(shown.out, /^content: healthy \(100\/100\)/m, shown.out);
    assert.match(shown.out, /– content\.canonical-matches\s+no canonical link on the page/);
  });
});

test('CLI: the same page with a budget below its link count stays content:unknown', async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'input-content-cli-'));
  await withFixture(async (base) => {
    const url = `${base}/page`;
    const imported = await cli([
      'import', url, '--store', `fs:${store}`, '--owner', 'local', '--type', 'partner_directory',
      '--check-links', '1',
    ]);
    assert.equal(imported.code, 0, imported.err);
    assert.match(imported.out, /content:unknown/, imported.out);
  });
});
