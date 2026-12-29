import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostRateLimiter, parseRetryAfter, fetchPolicy, hostOf } from '../dist/index.js';

test('politeness: one request per host per second, measured on an injected clock', async () => {
  let clock = 0;
  const sleeps = [];
  const limiter = new HostRateLimiter({
    minIntervalMs: 1000,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  await limiter.acquire('https://a.example/one');
  clock += 100;
  await limiter.acquire('https://a.example/two');
  assert.deepEqual(sleeps, [900], 'second request to the same host waits out the interval');
  clock += 1000;
  await limiter.acquire('https://b.example/three');
  assert.deepEqual(sleeps, [900], 'a different host is not throttled by the first host');
});

test('politeness: history records what actually happened, for the log', async () => {
  let clock = 0;
  const limiter = new HostRateLimiter({ now: () => clock, sleep: async (ms) => { clock += ms; } });
  await limiter.acquire('https://a.example/1');
  await limiter.acquire('https://a.example/2');
  const history = limiter.history();
  assert.equal(history.length, 2);
  assert.equal(history[1].waitedMs, 1000);
  assert.equal(history[0].host, 'a.example');
});

test('politeness: Retry-After is honoured as seconds, date or fallback', () => {
  assert.equal(parseRetryAfter('7'), 7000);
  assert.equal(parseRetryAfter(undefined, 1234), 1234);
  const future = new Date(Date.now() + 4000).toUTCString();
  const parsed = parseRetryAfter(future);
  assert.ok(parsed > 0 && parsed <= 4000, `parsed ${parsed}`);
  assert.equal(parseRetryAfter('not-a-date', 999), 999);
  assert.equal(parseRetryAfter('999999'), 300_000, 'absurd Retry-After is capped');
});

test('politeness: third-party mode respects robots, own-listing does not, both stay rate limited', () => {
  const third = fetchPolicy('third-party');
  const own = fetchPolicy('own-listing');
  assert.equal(third.respectRobots, true);
  assert.equal(own.respectRobots, false);
  assert.equal(third.minIntervalMs, 1000);
  assert.equal(own.minIntervalMs, 1000);
  assert.match(third.userAgent, /presencekit/);
});

test('politeness: hostOf is case-insensitive and tolerant of junk', () => {
  assert.equal(hostOf('https://WWW.Example.COM/x'), 'www.example.com');
  assert.equal(hostOf('not a url'), 'not a url');
});
