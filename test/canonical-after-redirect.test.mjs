/**
 * A canonical link can name the document's final HTTPS URL when the original pin uses HTTP.
 * The client should match the canonical against both addresses after a redirect.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeHealth, extractFacts, healthSummary } from '../dist/index.js';
import { canonicalVerdict } from '../dist/core/health.js';

const PINNED = 'http://directory.example.com/partners/acme-sync';
const ANSWERED = 'https://directory.example.com/partners/acme-sync';

function listing(overrides = {}) {
  return {
    id: 'lst_test',
    url: PINNED,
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

function page(canonical) {
  return `<!doctype html><html><head><title>Acme Sync</title>
<meta name="description" content="Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.">
${canonical === null ? '' : `<link rel="canonical" href="${canonical}" />`}
</head><body><h1>Acme Sync</h1><p>Acme Sync helps teams sync.</p></body></html>`;
}

function observation(html, { pinned = PINNED, finalUrl = ANSWERED, redirects = [ANSWERED] } = {}) {
  return {
    id: 'obs_1',
    listingId: 'lst_test',
    url: pinned,
    fetchedAt: '2026-12-13T00:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html',
    bytes: html.length,
    contentHash: 'obs_1-hash',
    // Facts are resolved against the document's own base — the URL that answered.
    facts: extractFacts(html, finalUrl),
    fetch: { mode: 'third-party', finalUrl, attempts: 1, redirects, durationMs: 3, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

function row(scores, id) {
  for (const axis of scores) {
    const found = axis.checks.find((c) => c.id === id);
    if (found) return found;
  }
  throw new Error(`no ${id} row`);
}

// ---------------------------------------------------------------- pure table

test('a page that names its own pin is byte-identical to before: the canonical, nothing else', () => {
  const verdict = canonicalVerdict({ canonical: ANSWERED, pinned: ANSWERED });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.matched, 'pinned');
  assert.equal(verdict.sentence, ANSWERED);
  assert.deepEqual(verdict.evidence, { canonical: ANSWERED, pinned: ANSWERED });
  assert.equal(verdict.inapplicable, false);
});

test('a canonical naming where the request landed passes, and says so', () => {
  const verdict = canonicalVerdict({ canonical: ANSWERED, pinned: PINNED, finalUrl: ANSWERED });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.matched, 'answered');
  assert.match(verdict.sentence, new RegExp(`^${ANSWERED.replace(/[.]/g, '\\.')} — the pinned URL `));
  assert.match(verdict.sentence, /redirects there, and the page names the address that answered it/);
  assert.equal(verdict.evidence.finalUrl, ANSWERED);
});

test('a canonical naming a third address still fails, and names both addresses it was compared with', () => {
  const verdict = canonicalVerdict({ canonical: 'https://elsewhere.example.com/x', pinned: PINNED, finalUrl: ANSWERED });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.matched, null);
  assert.match(verdict.sentence, /does not match the pinned URL or the URL that answered \(https:\/\/directory\.example\.com\/partners\/acme-sync\)/);
  assert.equal(verdict.evidence.finalUrl, ANSWERED);
});

test('with no redirect there is no answer to compare with: the old sentence, word for word', () => {
  const same = canonicalVerdict({ canonical: 'https://elsewhere.example.com/x', pinned: PINNED, finalUrl: PINNED });
  assert.equal(same.ok, false);
  assert.equal(same.sentence, 'https://elsewhere.example.com/x does not match the pinned URL');
  assert.deepEqual(same.evidence, { canonical: 'https://elsewhere.example.com/x', pinned: PINNED });
  const absent = canonicalVerdict({ canonical: 'https://elsewhere.example.com/x', pinned: PINNED, finalUrl: null });
  assert.equal(absent.sentence, 'https://elsewhere.example.com/x does not match the pinned URL');
  // and a canonical that names the pin is never re-worded just because a `finalUrl` repeats it
  const repeats = canonicalVerdict({ canonical: PINNED, pinned: PINNED, finalUrl: PINNED });
  assert.equal(repeats.sentence, PINNED);
  assert.deepEqual(repeats.evidence, { canonical: PINNED, pinned: PINNED });
});

test('no canonical is still nothing to compare — inapplicable, never a failure', () => {
  const verdict = canonicalVerdict({ canonical: null, pinned: PINNED, finalUrl: ANSWERED });
  assert.equal(verdict.ok, null);
  assert.equal(verdict.inapplicable, true);
  assert.equal(verdict.sentence, 'no canonical link on the page, so there is nothing to compare with the pinned URL');
});

// ---------------------------------------------------------------- engine

test('a pin that redirects to the page grades exactly like the pin that answered', () => {
  const redirected = computeHealth({ listing: listing(), observation: observation(page(ANSWERED)) });
  const direct = computeHealth({
    listing: listing({ url: ANSWERED }),
    observation: observation(page(ANSWERED), { pinned: ANSWERED, finalUrl: ANSWERED, redirects: [] }),
  });
  const redirectedRow = row(redirected, 'content.canonical-matches');
  assert.equal(redirectedRow.ok, true, 'the page names the address that answered: that is a match');
  assert.equal(redirectedRow.evidence.finalUrl, ANSWERED);
  assert.equal(healthSummary(redirected).content, healthSummary(direct).content);
  const directRow = row(direct, 'content.canonical-matches');
  assert.equal(directRow.detail, ANSWERED, 'the unredirected page keeps its old sentence');
});

test('a page that really points elsewhere is still degraded, and the row names both addresses', () => {
  const scores = computeHealth({
    listing: listing(),
    observation: observation(page('https://elsewhere.example.com/acme')),
  });
  const canonical = row(scores, 'content.canonical-matches');
  assert.equal(canonical.ok, false);
  assert.match(canonical.detail, /or the URL that answered/);
  assert.equal(healthSummary(scores).content, 'degraded');
});

// ---------------------------------------------------------------- real CLI

test('CLI: importing the http URL of a page that redirects to https no longer reports a canonical mismatch', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    if (req.url === '/go') {
      res.writeHead(302, { location: '/partners/acme-sync' });
      res.end();
      return;
    }
    if (req.url === '/partners/acme-sync') {
      const pin = `http://127.0.0.1:${port}/go`;
      const answered = `http://127.0.0.1:${port}/partners/acme-sync`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page(answered).replace('<h1>Acme Sync</h1>', `<h1>Acme Sync</h1><!-- pinned ${pin} -->`));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('no');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-canonical-'));
  try {
    const { PresenceEngine } = await import('../dist/index.js');
    const { FsStore } = await import('../dist/adapters/store-fs.js');
    const { HttpFetcher } = await import('../dist/adapters/fetch-http.js');
    const engine = new PresenceEngine({
      store: new FsStore(store),
      fetcher: new HttpFetcher({ minIntervalMs: 0 }),
      now: () => new Date('2026-12-13T12:00:00.000Z'),
    });
    const [result] = await engine.importUrls([`http://127.0.0.1:${port}/go`], {
      ownerId: 'local',
      type: 'partner_directory',
    });
    assert.equal(result.listing.url, `http://127.0.0.1:${port}/go`, 'the listing is pinned at the URL that was asked for');
    const canonical = row(result.health, 'content.canonical-matches');
    assert.equal(canonical.ok, true, `canonical row: ${canonical.detail}`);
    assert.equal(canonical.evidence.finalUrl, `http://127.0.0.1:${port}/partners/acme-sync`);
    assert.match(canonical.detail, /names the address that answered it/);
    assert.ok(requests.includes('/partners/acme-sync'), 'the redirect target really was fetched');
  } finally {
    server.close();
    fs.rmSync(store, { recursive: true, force: true });
  }
});
