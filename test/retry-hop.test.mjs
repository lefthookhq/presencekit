// Retries belong to the hop that failed, not to the chain that led to it.
//
// Measured before this change, on the adapter with a two-hop chain (`/a` → `302 /b`) whose final
// hop answered `503` once and then `200`: `fetch` wrapped the whole walk in its retry loop, so the
// retry re-requested **every** hop before the one that failed — `['/a', '/b', '/a', '/b']`, two
// requests to `/a` for a fault on `/b`. A three-hop chain paid more, and a `429` on the last hop
// re-ran the chain as well. Two more consequences of the same shape: an `onRequest` record could
// not say *which* URL answered (only the one asked for), and `maxAttempts: 0` made zero requests and
// threw `fetch failed after 0 attempt(s)`.
import test from 'node:test';
import assert from 'node:assert/strict';

import { HttpFetcher, HostRateLimiter } from '../dist/index.js';

function headers(map) {
  return {
    get: (key) => map[key.toLowerCase()] ?? null,
    forEach: (fn) => Object.entries(map).forEach(([k, v]) => fn(v, k)),
  };
}

function response({ status = 200, body = '<html><head><title>ok</title></head></html>', url, map = { 'content-type': 'text/html' } }) {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    redirected: false,
    headers: headers(map),
    async text() {
      return body;
    },
    async arrayBuffer() {
      const chunk = new TextEncoder().encode(body);
      return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
    },
  };
}

/**
 * A fetcher whose `fetchImpl` answers by path from a script. A path's script is consumed one
 * response per request; the **last** entry repeats, so `['/b', [503, 200]]` answers 503 then 200.
 */
function harness(routes, options = {}) {
  const base = 'https://a.example';
  const calls = [];
  const sleeps = [];
  const records = [];
  let clock = 0;
  const sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  const scripted = new Map();
  for (const [path, list] of Object.entries(routes)) scripted.set(path, Array.isArray(list) ? list.slice() : [list]);

  const limiter = new HostRateLimiter({ minIntervalMs: 0, now: () => clock, sleep });
  const fetcher = new HttpFetcher({
    limiter,
    sleep,
    now: () => new Date('2026-12-12T00:00:00.000Z'),
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
    onRequest: (record) => records.push(record),
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      calls.push(path);
      const queue = scripted.get(path);
      if (!queue || queue.length === 0) throw new Error(`unexpected request ${url}`);
      const spec = queue.length > 1 ? queue.shift() : queue[0];
      if (spec instanceof Error) throw spec;
      return typeof spec === 'function' ? spec(url) : response({ ...spec, url: `${base}${path}` });
    },
  });
  return { fetcher, calls, sleeps, records, base };
}

const redirectTo = (location) => ({ status: 302, map: { location }, body: '' });

test('retry-hop: a 5xx at the end of a chain re-requests that hop only', async () => {
  const { fetcher, calls, base } = harness({
    '/a': redirectTo('/b'),
    '/b': [{ status: 503, map: {} }, { status: 200 }],
  });
  const result = await fetcher.fetch({ url: `${base}/a`, mode: 'own-listing' });
  assert.equal(result.status, 200);
  // `attempts` is requests spent, so the chain costs 3: /a once and /b twice.
  assert.equal(result.attempts, 3, 'requests spent across the chain');
  assert.deepEqual(calls, ['/a', '/b', '/b'], 'the first hop is requested once');
  assert.equal(result.finalUrl, `${base}/b`);
});

test('retry-hop: a 429 at the end of a chain backs off and re-requests that hop only', async () => {
  const { fetcher, calls, sleeps, base } = harness({
    '/a': redirectTo('/b'),
    '/b': [{ status: 429, map: { 'retry-after': '1' } }, { status: 200 }],
  });
  const result = await fetcher.fetch({ url: `${base}/a`, mode: 'own-listing' });
  assert.equal(result.status, 200);
  assert.deepEqual(calls, ['/a', '/b', '/b'], `requests: ${JSON.stringify(calls)}`);
  assert.ok(sleeps.includes(1000), `expected the Retry-After back-off, got ${sleeps.join(',')}`);
});

test('retry-hop: a hop that never answers names the hop it gave up on, not just the first URL', async () => {
  const { fetcher, calls, base } = harness({
    '/a': redirectTo('/b'),
    '/b': [new Error('connect ECONNREFUSED'), new Error('connect ECONNREFUSED')],
  }, { maxAttempts: 2 });
  await assert.rejects(
    () => fetcher.fetch({ url: `${base}/a`, mode: 'own-listing' }),
    (error) => {
      assert.match(error.message, /fetch failed after 2 attempt\(s\) for https:\/\/a\.example\/a \(at https:\/\/a\.example\/b\)/);
      return true;
    },
  );
  assert.deepEqual(calls, ['/a', '/b', '/b'], 'the earlier hop is not re-requested after the failure');
});

test('retry-hop: onRequest says which URL answered and how many requests it took', async () => {
  const { fetcher, records, base } = harness({
    '/a': redirectTo('/b'),
    '/b': [{ status: 503, map: {} }, { status: 200 }],
  });
  await fetcher.fetch({ url: `${base}/a`, mode: 'own-listing' });
  assert.equal(records.length, 1, 'one record per fetch, not one per request');
  assert.equal(records[0].url, `${base}/a`, 'the URL the caller asked for');
  assert.equal(records[0].finalUrl, `${base}/b`, 'the URL that answered');
  assert.equal(records[0].attempts, 3, 'requests spent across the chain');
});

test('retry-hop: maxAttempts 0 still makes one request (a bound is never "do nothing")', async () => {
  const { fetcher, calls, base } = harness({ '/x': [{ status: 200 }] }, { maxAttempts: 0 });
  const result = await fetcher.fetch({ url: `${base}/x`, mode: 'own-listing' });
  assert.equal(result.status, 200);
  assert.equal(result.attempts, 1);
  assert.deepEqual(calls, ['/x']);
});

test('retry-hop: a 5xx on the last attempt is the answer, not an error', async () => {
  const { fetcher, calls, base } = harness({ '/x': [{ status: 503, map: {} }] }, { maxAttempts: 1 });
  const result = await fetcher.fetch({ url: `${base}/x`, mode: 'own-listing' });
  assert.equal(result.status, 503);
  assert.equal(result.attempts, 1);
  assert.deepEqual(calls, ['/x']);
});
