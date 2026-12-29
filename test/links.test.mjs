import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryStore,
  PresenceEngine,
  HttpLinkChecker,
  computeHealth,
  extractFacts,
} from '../dist/index.js';
import { PAGE_V1, fakeFetcher } from './helpers/fixtures.mjs';

const LISTING_URL = 'https://directory.example.com/partners/acme-sync';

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

function observation(html) {
  return {
    id: 'obs_1',
    listingId: 'lst_test',
    url: LISTING_URL,
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html',
    bytes: html.length,
    contentHash: 'h1',
    facts: extractFacts(html, LISTING_URL),
    fetch: { mode: 'third-party', finalUrl: LISTING_URL, attempts: 1, redirects: [], durationMs: 3, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

test('link checker: reports 4xx as broken, 3xx and 2xx as fine, unreachable as unknown status', async () => {
  const fetcher = {
    async fetch(request) {
      if (request.url.endsWith('/dead')) {
        return { url: request.url, finalUrl: request.url, status: 404, headers: {}, body: '', bytes: 0, fetchedAt: 'x', durationMs: 1, redirects: [], attempts: 1 };
      }
      if (request.url.endsWith('/moved')) {
        return { url: request.url, finalUrl: 'https://elsewhere.example/', status: 301, headers: {}, body: '', bytes: 0, fetchedAt: 'x', durationMs: 1, redirects: [], attempts: 1 };
      }
      if (request.url.endsWith('/boom')) throw new Error('connect ECONNRESET');
      return { url: request.url, finalUrl: request.url, status: 200, headers: {}, body: 'ok', bytes: 2, fetchedAt: 'x', durationMs: 1, redirects: [], attempts: 1 };
    },
  };
  const checker = new HttpLinkChecker(fetcher);
  const results = await checker.check([
    'https://a.example/ok',
    'https://a.example/dead',
    'https://a.example/moved',
    'https://a.example/boom',
  ]);
  assert.deepEqual(
    results.map((r) => [r.url.split('/').pop(), r.status, r.ok]),
    [
      ['ok', 200, true],
      ['dead', 404, false],
      ['moved', 301, true],
      ['boom', null, false],
    ],
  );
  assert.match(results[3].error, /ECONNRESET/);
});

test('link checker: never expands the set it was given', async () => {
  const seen = [];
  const fetcher = {
    async fetch(request) {
      seen.push(request.url);
      return { url: request.url, finalUrl: request.url, status: 200, headers: {}, body: '', bytes: 0, fetchedAt: 'x', durationMs: 1, redirects: [], attempts: 1 };
    },
  };
  const checker = new HttpLinkChecker(fetcher);
  await checker.check(['https://a.example/1', 'https://a.example/2', 'https://a.example/3'], { maxUrls: 2 });
  assert.equal(seen.length, 2);
});

test('health: no link checker means the check is inapplicable, never a silent pass', () => {
  const scores = computeHealth({ listing: listing(), observation: observation(PAGE_V1) });
  const check = scores.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
  assert.equal(check.ok, null);
  assert.match(check.detail, /not enabled/);
});

test('health: with resolutions, a broken link fails the check and names the URL', () => {
  const scores = computeHealth({
    listing: listing(),
    observation: observation(PAGE_V1),
    links: [
      { url: 'https://directory.example.com/a', status: 200, ok: true },
      { url: 'https://directory.example.com/b', status: 404, ok: false },
    ],
  });
  const check = scores.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
  assert.equal(check.ok, false);
  assert.match(check.detail, /1 of 2 link\(s\) broken/);
  assert.deepEqual(check.evidence.broken, [{ url: 'https://directory.example.com/b', status: 404 }]);
});

test('engine: resolves only same-host links by default, within the budget', async () => {
  const html = PAGE_V1 + '<a href="/docs">docs</a><a href="https://other.example/x">offsite</a>';
  const fetcher = fakeFetcher({ [LISTING_URL]: html });
  const requested = [];
  const linkChecker = {
    name: 'test-checker',
    async check(urls, options) {
      requested.push({ urls, options });
      return urls.map((url) => ({ url, status: 200, ok: true }));
    },
  };
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    linkChecker,
    linkBudget: 2,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  assert.equal(requested.length, 1);
  assert.ok(requested[0].urls.length <= 2, `budget respected, got ${requested[0].urls.length}`);
  assert.ok(
    requested[0].urls.every((url) => new URL(url).host === 'directory.example.com'),
    `same-host only, got ${requested[0].urls.join(', ')}`,
  );
  const check = result.health.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
  // PAGE_V1 plus /docs is three same-host links and the budget reads two, so the row names the third
  // as unread and stays an unknown. It used to read `ok: true, "2 outbound link(s) resolved"`, which
  // reported a sample of the page as the page.
  assert.equal(check.ok, null, JSON.stringify(check));
  assert.equal(check.detail, '2 of 3 outbound link(s) checked, 1 not checked (link budget): no dead link among those read');
  assert.deepEqual(check.evidence.unchecked, ['https://directory.example.com/partners/acme-sync/pricing']);
});

test('engine: linkScope "all" also resolves off-host links', async () => {
  const html = PAGE_V1 + '<a href="https://other.example/x">offsite</a>';
  const requested = [];
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fakeFetcher({ [LISTING_URL]: html }),
    linkChecker: {
      name: 'test-checker',
      async check(urls) {
        requested.push(...urls);
        return urls.map((url) => ({ url, status: 200, ok: true }));
      },
    },
    linkBudget: 5,
    linkScope: 'all',
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  assert.ok(requested.includes('https://other.example/x'));
});

test('engine: a checker that throws cannot turn into a passing check', async () => {
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fakeFetcher({ [LISTING_URL]: PAGE_V1 }),
    linkChecker: {
      name: 'exploding-checker',
      async check() {
        throw new Error('checker unavailable');
      },
    },
    linkBudget: 3,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  const check = result.health.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
  // An unavailable check is not a pass — and it is not a page full of dead links either. The
  // old `ok: false` reported a checker outage as broken links, which the reader cannot tell apart
  // from a genuine 404. `null` with a named reason says exactly what is known: nothing.
  assert.equal(check.ok, null, 'an unavailable check is not a pass and not a failure');
  assert.match(check.detail, /the link check itself failed/);
});
