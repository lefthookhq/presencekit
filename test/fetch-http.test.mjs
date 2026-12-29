import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HttpFetcher, HostRateLimiter } from '../dist/index.js';

function headers(map) {
  return {
    get: (key) => map[key.toLowerCase()] ?? null,
    forEach: (fn) => Object.entries(map).forEach(([k, v]) => fn(v, k)),
  };
}

function response({ status = 200, body = '<html></html>', url = 'https://a.example/x', map = { 'content-type': 'text/html' }, redirected = false }) {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    redirected,
    headers: headers(map),
    async text() {
      return body;
    },
    // A real Response reads its bytes once; the fetcher decodes them in the declared charset.
    async arrayBuffer() {
      const chunk = new TextEncoder().encode(body);
      return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
    },
  };
}

function harness(responses, options = {}) {
  const robotsBody = options.robots ?? 'User-agent: *\nDisallow: /nothing\n';
  const calls = [];
  const sleeps = [];
  let clock = 0;
  const limiter = new HostRateLimiter({
    minIntervalMs: 0,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  const fetcher = new HttpFetcher({
    limiter,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => new Date('2026-12-08T00:00:00.000Z'),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      // robots.txt never consumes a scripted response: it is infrastructure.
      if (url.endsWith('/robots.txt')) return response({ body: robotsBody, url });
      const next = responses.shift();
      if (!next) throw new Error(`unexpected request ${url}`);
      return typeof next === 'function' ? next(url, init) : next;
    },
  });
  return { fetcher, calls, sleeps };
}

test('http fetcher: returns a FetchResponse with headers, bytes and timing', async () => {
  const { fetcher, calls } = harness([response({ body: '<title>hi</title>' })]);
  const result = await fetcher.fetch({ url: 'https://a.example/x', mode: 'third-party' });
  assert.equal(result.status, 200);
  assert.equal(result.body, '<title>hi</title>');
  assert.equal(result.bytes, 17);
  assert.equal(result.headers['content-type'], 'text/html');
  assert.equal(result.fetchedAt, '2026-12-08T00:00:00.000Z');
  assert.match(calls[0].init.headers['user-agent'], /presencekit/);
});

test('http fetcher: obeys 429 Retry-After and then succeeds', async () => {
  const { fetcher, sleeps } = harness([
    response({ status: 429, map: { 'retry-after': '2' } }),
    response({ status: 200, body: 'ok' }),
  ]);
  const result = await fetcher.fetch({ url: 'https://a.example/x', mode: 'third-party' });
  assert.equal(result.status, 200);
  assert.equal(result.attempts, 2);
  assert.ok(sleeps.includes(2000), `expected a 2s back-off, got ${sleeps.join(',')}`);
});

test('http fetcher: gives up after maxAttempts of 429 rather than hammering', async () => {
  const { fetcher, calls } = harness([
    response({ status: 429, map: { 'retry-after': '0' } }),
    response({ status: 429, map: { 'retry-after': '0' } }),
    response({ status: 429, map: { 'retry-after': '0' } }),
  ]);
  await assert.rejects(
    () => fetcher.fetch({ url: 'https://a.example/x', mode: 'third-party' }),
    /429 Too Many Requests after 3 attempts/,
  );
  assert.equal(calls.filter((call) => !call.url.endsWith('/robots.txt')).length, 3);
});

test('http fetcher: retries a 5xx once and returns the eventual success', async () => {
  const { fetcher } = harness([response({ status: 503 }), response({ status: 200, body: 'fine' })]);
  const result = await fetcher.fetch({ url: 'https://a.example/x', mode: 'third-party' });
  assert.equal(result.status, 200);
  assert.equal(result.attempts, 2);
});

test('http fetcher: robots.txt disallow blocks a third-party fetch', async () => {
  const { fetcher, calls } = harness([], { robots: 'User-agent: *\nDisallow: /private\n' });
  await assert.rejects(
    () => fetcher.fetch({ url: 'https://a.example/private/page', mode: 'third-party' }),
    /blocked by robots.txt/,
  );
  assert.equal(calls.filter((call) => !call.url.endsWith('/robots.txt')).length, 0, 'the page itself was never requested');
});

test('http fetcher: robots.txt is cached per host, not re-fetched per page', async () => {
  const { fetcher, calls } = harness([response({ body: 'a' }), response({ body: 'b' })]);
  await fetcher.fetch({ url: 'https://a.example/a', mode: 'third-party' });
  await fetcher.fetch({ url: 'https://a.example/b', mode: 'third-party' });
  assert.equal(calls.filter((call) => call.url.includes('robots.txt')).length, 1);
});

test('http fetcher: own-listing mode skips robots entirely', async () => {
  const { fetcher, calls } = harness([response({ body: 'ok' })]);
  await fetcher.fetch({ url: 'https://a.example/private/page', mode: 'own-listing' });
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].url.includes('robots.txt'));
});

test('http fetcher: a DNS failure keeps its cause in the message, not just "fetch failed"', async () => {
  const dnsFailure = () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND nope.example'), { code: 'ENOTFOUND' });
    throw new TypeError('fetch failed', { cause });
  };
  const { fetcher } = harness([dnsFailure, dnsFailure, dnsFailure]);
  await assert.rejects(
    () => fetcher.fetch({ url: 'https://a.example/x', mode: 'own-listing' }),
    (error) => {
      assert.match(error.message, /fetch failed ← /);
      assert.match(error.message, /ENOTFOUND/);
      return true;
    },
  );
});
