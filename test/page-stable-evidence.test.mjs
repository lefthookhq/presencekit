/**
 * the row that announces a change must not point at a drift report that denies it.
 *
 * `content.page-stable` read its verdict from `contentHash`: a sha256 over the response body with
 * whitespace collapsed. The drift report's unit is what the page *says* (`diffFacts` over the
 * extracted facts), and the row's own sentence points a reader at that report. On a real fixture —
 * a page carrying a per-request `<script nonce>` and a `<!-- build N -->` stamp, saying exactly the
 * same thing every time — measured before this fix, on every check:
 *
 *   content.page-stable  ok=true w=0  "page content changed since the previous check (informational; see drift)"
 *   drift: {cosmetic:0, material:0, policy:0, liveness:0}   changes: []
 *
 * The row sent the reader to a report with nothing in it, and did so forever: a nonce is not a
 * change to the page. Now `pageStability(previous, observation)` answers from `diffFacts` — the
 * drift report's own comparison — so the sentence, the evidence (`changed`, `bodyChanged`, `fields`)
 * and the report cannot disagree; a body that moved with no fact behind it says so in its own words.
 *
 * Unchanged: the verdict (informational, weight 0, `ok: true`), an unchanged page's sentence, a page
 * whose facts really moved ("page content changed … see drift"), and a non-2xx page (which never
 * emits the row at all).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { MemoryStore, PresenceEngine, pageStability } from '../dist/index.js';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
const URL_ = 'https://directory.example.com/partners/acme-sync';
const DESCRIPTION =
  'Run every partner program from one place, with a real partner portal, co-marketing and a clean revenue share.';

const html = (body, { stamp = '', nonce = '' } = {}) =>
  `<!doctype html><html><head><title>Acme Partner Program</title>` +
  `<meta name="description" content="${DESCRIPTION}">` +
  (nonce ? `<script nonce="${nonce}">window.__req=1;</script>` : '') +
  (stamp ? `<!-- build ${stamp} -->` : '') +
  `</head><body><h1>Acme Partner Program</h1>${body}</body></html>`;

const BASE_BODY = '<p>We run partner programs for software companies.</p><p>Contact us any time.</p>';

/** A fetcher whose body the test owns, so a "change" is one variable, not a network hiccup. */
function scriptedFetcher(get) {
  return {
    async fetch(request) {
      const body = get();
      return {
        url: request.url,
        finalUrl: request.url,
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body,
        bytes: Buffer.byteLength(body),
        fetchedAt: '2026-12-13T00:00:00.000Z',
        durationMs: 1,
        redirects: [],
        attempts: 1,
      };
    },
  };
}

const row = (result, id) =>
  result.health.find((axis) => axis.axis === 'content').checks.find((check) => check.id === id);
const noDrift = (report) => Object.values((report && report.counts) || {}).every((count) => count === 0);

test('pageStability: a hash difference is not a content change', () => {
  const facts = { name: 'Acme', title: 'Acme Partner Program', description: DESCRIPTION, canonical: null, categories: [], claims: [], links: [], images: [], jsonLdTypes: [] };
  const observation = (hash, over = {}) => ({ facts: { ...facts, ...over }, httpStatus: 200, fetch: { finalUrl: URL_ }, contentHash: hash });

  assert.deepEqual(
    pageStability(observation('aa'), observation('aa')),
    { changed: false, bodyChanged: false, fields: [] },
    'same body, same facts: unchanged',
  );
  assert.deepEqual(
    pageStability(observation('aa'), observation('bb')),
    { changed: false, bodyChanged: true, fields: [] },
    'a different body with identical facts is not a content change',
  );
  assert.deepEqual(
    pageStability(observation('aa'), observation('bb', { claims: ['Rated #1 in 2026'] })),
    { changed: true, bodyChanged: true, fields: ['claims'] },
    'a new claim is a content change, and the field is named',
  );
  assert.deepEqual(
    pageStability(null, observation('aa')),
    { changed: false, bodyChanged: false, fields: [] },
    'the first observation is a baseline, not a change',
  );
});

test('engine: a rotating nonce does not become "page content changed", on any check', async () => {
  let served = html(BASE_BODY);
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: scriptedFetcher(() => served),
    now: () => new Date('2026-12-13T12:00:00.000Z'),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_], { ownerId: 'owner-1', type: 'partner_directory' });
  const id = imported.listing.id;

  for (let n = 1; n <= 3; n += 1) {
    served = html(BASE_BODY, { nonce: `r${n}-${'x'.repeat(n)}`, stamp: String(n) });
    const [result] = await engine.check({ ids: [id] });
    const stable = row(result, 'content.page-stable');
    assert.equal(stable.ok, true, 'the verdict stays informational');
    assert.equal(stable.weight, 0, 'and out of the score');
    assert.equal(stable.detail.includes('page content changed'), false, `check ${n} claims a change: ${stable.detail}`);
    assert.equal(stable.evidence.changed, false);
    assert.equal(stable.evidence.bodyChanged, true, 'the bytes really did move, and the row says so');
    assert.deepEqual(stable.evidence.fields, []);
    assert.ok(noDrift(result.drift), `drift must agree the page did not change: ${JSON.stringify(result.drift && result.drift.counts)}`);
    assert.ok(stable.detail.includes('nothing the page says did'), stable.detail);
    assert.ok(stable.detail.includes('drift has no changes'), stable.detail);
  }
});

test('engine: when a fact really moves, the row and the drift report name the same field', async () => {
  let served = html(BASE_BODY);
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: scriptedFetcher(() => served),
    now: () => new Date('2026-12-13T12:00:00.000Z'),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_], { ownerId: 'owner-1', type: 'partner_directory' });
  const id = imported.listing.id;

  served = html(`${BASE_BODY}<p>Rated #1 partner program in 2026.</p>`, { nonce: 'z', stamp: '2' });
  const [result] = await engine.check({ ids: [id] });
  const stable = row(result, 'content.page-stable');
  assert.equal(stable.detail, 'page content changed since the previous check (informational; see drift)');
  assert.equal(stable.evidence.changed, true);
  assert.deepEqual(stable.evidence.fields, ['claims']);

  assert.equal(result.drift.counts.material, 1, JSON.stringify(result.drift.counts));
  assert.deepEqual(result.drift.changes.map((change) => change.field), ['claims'], 'the report the row points at names the same field');
  assert.equal(stable.evidence.changed, result.drift.changes.length > 0, 'the row and the report cannot disagree');
});

test('engine: a change the drift report cannot see (an image tracking parameter) is not announced either', async () => {
  let served = html(`<img src="https://cdn.example.com/logo.png?utm_source=email" alt="Acme">`);
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: scriptedFetcher(() => served),
    now: () => new Date('2026-12-13T12:00:00.000Z'),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_], { ownerId: 'owner-1', type: 'partner_directory' });
  const id = imported.listing.id;

  served = html(`<img src="https://cdn.example.com/logo.png?utm_medium=email" alt="Acme">`);
  const [result] = await engine.check({ ids: [id] });
  const stable = row(result, 'content.page-stable');
  assert.ok(noDrift(result.drift), 'four spellings resolve to one target; the report is empty');
  assert.equal(stable.detail.includes('page content changed'), false, stable.detail);
  assert.equal(stable.evidence.changed, false);
  assert.equal(stable.evidence.bodyChanged, true);
});

test('engine: an unchanged page still says "page unchanged", row by row', async () => {
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: scriptedFetcher(() => html(BASE_BODY)),
    now: () => new Date('2026-12-13T12:00:00.000Z'),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_], { ownerId: 'owner-1', type: 'partner_directory' });
  const [result] = await engine.check({ ids: [imported.listing.id] });
  const stable = row(result, 'content.page-stable');
  assert.equal(stable.detail, 'page unchanged since previous check');
  assert.deepEqual(stable.evidence.changed, false);
  assert.deepEqual(stable.evidence.bodyChanged, false);
});

test('engine: a 404 page still has no page-stable row, and adds none', async () => {
  let status = 200;
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        const body = status === 200 ? html(BASE_BODY) : '<title>Not Found</title><h1>Not Found</h1>';
        return {
          url: request.url,
          finalUrl: request.url,
          status,
          headers: { 'content-type': 'text/html' },
          body,
          bytes: Buffer.byteLength(body),
          fetchedAt: '2026-12-13T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    now: () => new Date('2026-12-13T12:00:00.000Z'),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_], { ownerId: 'owner-1', type: 'partner_directory' });
  status = 404;
  const [result] = await engine.check({ ids: [imported.listing.id] });
  assert.equal(row(result, 'content.page-stable'), undefined, 'a hash of an error page is not drift');
});

/* ------------------------------------------------------------------ the measured case, through the CLI */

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

test('CLI: a nonce-rotating page prints no change, and a real edit prints one with its drift', async () => {
  let n = 0;
  let extra = '';
  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nAllow: /\n');
    }
    n += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html(`${BASE_BODY}${extra}`, { nonce: `r${n}`, stamp: String(n) }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'stable-evidence-cli-'));
  try {
    await cli(['import', `${base}/`, '--store', `fs:${store}`, '--owner', 'local', '--type', 'partner_directory']);
    const first = await cli(['check', `${base}/`, '--store', `fs:${store}`, '--owner', 'local']);
    assert.equal(first.code, 0, first.err);

    const quiet = await cli(['show', `${base}/`, '--store', `fs:${store}`, '--owner', 'local', '--json']);
    const quietDoc = JSON.parse(quiet.out);
    const quietRow = quietDoc.health.find((a) => a.axis === 'content').checks.find((c) => c.id === 'content.page-stable');
    assert.equal(quietRow.detail.includes('page content changed'), false, `measured row: ${JSON.stringify(quietRow)}`);
    assert.equal(quietRow.evidence.changed, false);
    assert.equal(quietRow.evidence.bodyChanged, true, 'the nonce really does move the body');

    const quietText = await cli(['show', `${base}/`, '--store', `fs:${store}`, '--owner', 'local']);
    assert.ok(!quietText.out.includes('page content changed'), quietText.out);
    assert.ok(quietText.out.includes('the response body changed but nothing the page says did'), quietText.out);
    assert.ok(first.out.includes('drift:none'), `the check table the row points at says nothing moved:\n${first.out}`);

    extra = '<p>Rated #1 partner program in 2026.</p>';
    const second = await cli(['check', `${base}/`, '--store', `fs:${store}`, '--owner', 'local']);
    assert.equal(second.code, 0, second.err);
    const moved = await cli(['show', `${base}/`, '--store', `fs:${store}`, '--owner', 'local']);
    assert.ok(moved.out.includes('page content changed since the previous check'), moved.out);
    assert.ok(second.out.includes('M1'), `the drift cell the row points at names the material change:\n${second.out}`);
  } finally {
    server.close();
  }
});
