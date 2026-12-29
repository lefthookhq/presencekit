import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HttpFetcher,
  HostRateLimiter,
  parseRobotsTxt,
  robotsRulesFor,
  robotsPatternMatches,
  robotsAllows,
} from '../dist/index.js';

// ---------------------------------------------------------------------------------------------
// The grammar (RFC 9309 §2.2): longest match wins, a tie goes to the allow, `*` and `$`.
// ---------------------------------------------------------------------------------------------

const rules = (text, product = 'presencekit') => robotsRulesFor(parseRobotsTxt(text), product);

test('robots: the longest matching rule wins, so Allow: / does not cancel Disallow: /private/', () => {
  // Measured on the built CLI before the fix: this file allowed /private/secret, because the old
  // reader returned on the first matching Allow prefix.
  const r = rules('User-agent: *\nAllow: /\nDisallow: /private/\n');
  assert.equal(robotsAllows(r, '/private/secret').allowed, false);
  assert.equal(robotsAllows(r, '/partners/apply').allowed, true);
});

test('robots: on a tie the allow wins', () => {
  const r = rules('User-agent: *\nDisallow: /same\nAllow: /same\n');
  assert.equal(robotsAllows(r, '/same').allowed, true);
});

test('robots: a longer allow beats a broad disallow (the WordPress shape)', () => {
  const r = rules('User-agent: *\nDisallow: /wp-admin/\nAllow: /wp-admin/admin-ajax.php\n');
  assert.equal(robotsAllows(r, '/wp-admin/admin-ajax.php').allowed, true);
  assert.equal(robotsAllows(r, '/wp-admin/edit.php').allowed, false);
});

test('robots: `*` is any sequence, not a literal character', () => {
  assert.equal(robotsPatternMatches('/*/draft', '/partners/draft'), true);
  assert.equal(robotsPatternMatches('/*/draft', '/a/b/draft'), true);
  assert.equal(robotsPatternMatches('/*/draft', '/draft'), false);
  assert.equal(robotsPatternMatches('/a*b', '/a-very-long-b'), true);
  const r = rules('User-agent: *\nDisallow: /*/draft\n');
  assert.equal(robotsAllows(r, '/partners/draft').allowed, false);
  assert.equal(robotsAllows(r, '/partners/draft-two').allowed, false);
});

test('robots: a trailing $ anchors the end, and a bare prefix does not', () => {
  assert.equal(robotsPatternMatches('/page$', '/page'), true);
  assert.equal(robotsPatternMatches('/page$', '/page/child'), false);
  assert.equal(robotsPatternMatches('/page', '/page/child'), true);
  const anchored = rules('User-agent: *\nDisallow: /page$\n');
  assert.equal(robotsAllows(anchored, '/page').allowed, false);
  assert.equal(robotsAllows(anchored, '/page/child').allowed, true);
});

test('robots: the query string is part of the path a rule sees', () => {
  const r = rules('User-agent: *\nDisallow: /*?print=1\n');
  assert.equal(robotsAllows(r, '/article?print=1').allowed, false);
  assert.equal(robotsAllows(r, '/article?print=0').allowed, true);
});

test('robots: an empty Disallow grants everything, and a bare `Disallow:` line is not a rule', () => {
  const empty = rules('User-agent: *\nDisallow:\n');
  assert.deepEqual(empty, { allow: [], disallow: [] });
  assert.equal(robotsAllows(empty, '/anything').allowed, true);
});

test('robots: groups — a named product beats *, and another product’s group is invisible', () => {
  const text = [
    'User-agent: *',
    'Disallow: /for-others',
    '',
    'User-agent: presencekit',
    'Disallow: /only-us',
    '',
    'User-agent: someotherbot',
    'Disallow: /',
  ].join('\n');
  const r = rules(text);
  assert.equal(robotsAllows(r, '/only-us').allowed, false, 'the group naming presencekit applies');
  assert.equal(robotsAllows(r, '/for-others').allowed, true, 'the * group does not apply beside a named group');
  assert.equal(robotsAllows(r, '/anything').allowed, true);

  const starOnly = rules(text, 'unknown-crawler');
  assert.equal(robotsAllows(starOnly, '/for-others').allowed, false, 'everyone else gets the * group');
  assert.equal(robotsAllows(starOnly, '/only-us').allowed, true);
});

test('robots: consecutive User-agent lines share one group; a rule after them closes it', () => {
  const groups = parseRobotsTxt('User-agent: a\nUser-agent: b\nDisallow: /x\n\nUser-agent: c\nDisallow: /y\n');
  assert.deepEqual(
    groups.map((g) => ({ agents: g.agents, disallow: g.disallow })),
    [
      { agents: ['a', 'b'], disallow: ['/x'] },
      { agents: ['c'], disallow: ['/y'] },
    ],
  );
});

test('robots: the verdict names the rule that decided it, so a refusal can quote it', () => {
  const r = rules('User-agent: *\nDisallow: /private/\n');
  assert.deepEqual(robotsAllows(r, '/private/x'), {
    allowed: false,
    rule: { pattern: '/private/', allow: false },
  });
  assert.deepEqual(robotsAllows(r, '/public/x'), { allowed: true, rule: null });
});

// ---------------------------------------------------------------------------------------------
// The adapter: which origin is asked, and what a non-2xx answer means.
// ---------------------------------------------------------------------------------------------

function headers(map) {
  return {
    get: (key) => map[key.toLowerCase()] ?? null,
    forEach: (fn) => Object.entries(map).forEach(([k, v]) => fn(v, k)),
  };
}

function response({ status = 200, body = '<html></html>', url }) {
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    redirected: false,
    headers: headers({ 'content-type': 'text/html' }),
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

function harness({ robots = 'User-agent: *\nDisallow: /nothing\n', robotsStatus = 200 } = {}) {
  const calls = [];
  let clock = 0;
  const limiter = new HostRateLimiter({
    minIntervalMs: 0,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  const fetcher = new HttpFetcher({
    limiter,
    sleep: async (ms) => {
      clock += ms;
    },
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) {
        if (robotsStatus !== 200) return response({ status: robotsStatus, url });
        return response({ body: robots, url });
      }
      return response({ url });
    },
  });
  const pageCalls = () => calls.filter((url) => !url.endsWith('/robots.txt'));
  return { fetcher, calls, pageCalls };
}

test('robots: an http page asks its own origin — the old reader only ever asked https', async () => {
  // Measured: on an http fixture the old adapter requested https://host/robots.txt, the TLS
  // handshake failed, the catch swallowed it and the page was fetched anyway — robots.txt was
  // never read at all on any http origin.
  const { fetcher, calls, pageCalls } = harness({ robots: 'User-agent: *\nDisallow: /\n' });
  await assert.rejects(
    () => fetcher.fetch({ url: 'http://127.0.0.1:8080/private/secret', mode: 'third-party' }),
    /blocked by robots\.txt: http:\/\/127\.0\.0\.1:8080\/private\/secret — "Disallow: \/"/,
  );
  assert.deepEqual(calls, ['http://127.0.0.1:8080/robots.txt']);
  assert.equal(pageCalls().length, 0, 'the page was never requested');
});

test('robots: a file the site cannot serve (5xx/429) is not permission', async () => {
  for (const status of [503, 500, 429]) {
    const { fetcher, pageCalls } = harness({ robotsStatus: status });
    await assert.rejects(
      () => fetcher.fetch({ url: 'https://a.example/anything', mode: 'third-party' }),
      new RegExp(`robots\\.txt answered ${status}`),
    );
    assert.equal(pageCalls().length, 0, `a ${status} robots.txt must not be read as permission`);
  }
});

test('robots: a 404 (or 403) robots.txt carries no restrictions, per RFC 9309 §2.3.1.3', async () => {
  for (const status of [404, 403, 401]) {
    const { fetcher, pageCalls } = harness({ robotsStatus: status });
    const result = await fetcher.fetch({ url: 'https://a.example/anything', mode: 'third-party' });
    assert.equal(result.status, 200);
    assert.equal(pageCalls().length, 1, `${status} is "no rules", not a refusal`);
  }
});

test('robots: the cache is per origin, so http and https on one host are each read', async () => {
  const { fetcher, calls } = harness();
  await fetcher.fetch({ url: 'https://a.example/x', mode: 'third-party' });
  await fetcher.fetch({ url: 'https://a.example/y', mode: 'third-party' });
  await fetcher.fetch({ url: 'http://a.example/z', mode: 'third-party' });
  const robotsCalls = calls.filter((url) => url.endsWith('/robots.txt'));
  assert.deepEqual(robotsCalls, ['https://a.example/robots.txt', 'http://a.example/robots.txt']);
});

test('robots: own-listing mode never reads the file', async () => {
  const { fetcher, calls } = harness({ robots: 'User-agent: *\nDisallow: /\n' });
  await fetcher.fetch({ url: 'https://a.example/private/page', mode: 'own-listing' });
  assert.deepEqual(calls, ['https://a.example/private/page']);
});

// ---------------------------------------------------------------------------------------------
// End to end through the CLI against a real http fixture: the refusal is the reader's sentence,
// and the page is not fetched.
// ---------------------------------------------------------------------------------------------

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

function page() {
  return '<!doctype html><html><head><title>Acme Partners</title><meta name="description" content="Join the Acme partner programme."></head><body><h1>Acme Partners</h1></body></html>';
}

test('robots: the CLI answers a disallowed import with the rule, fetches no page, and imports the sibling', async () => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('User-agent: *\nAllow: /\nDisallow: /private/\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const run = (path) =>
    new Promise((resolve) => {
      const store = mkdtempSync(join(tmpdir(), 'pk-robots-'));
      const child = spawn(
        process.execPath,
        [CLI, 'import', `http://127.0.0.1:${port}${path}`, '--store', `fs:${store}`],
        { env: { ...process.env, NODE_NO_WARNINGS: '1' } },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

  try {
    hits.length = 0;
    const blocked = await run('/private/secret');
    assert.equal(blocked.code, 1, blocked.stdout + blocked.stderr);
    assert.match(blocked.stdout, /blocked by robots\.txt: http:\/\/127\.0\.0\.1:\d+\/private\/secret — "Disallow: \/private\/"/);
    assert.match(blocked.stdout, /\(policy-blocked\)|0 ok, 1 error\(s\)/);
    assert.deepEqual(hits.filter((hit) => hit !== '/robots.txt'), [], 'the disallowed page was never requested');

    hits.length = 0;
    const allowed = await run('/partners/apply');
    assert.equal(allowed.code, 0, allowed.stdout + allowed.stderr);
    assert.match(allowed.stdout, /1 ok, 0 error\(s\)/);
    assert.deepEqual(hits.filter((hit) => hit !== '/robots.txt'), ['/partners/apply']);
  } finally {
    server.close();
  }
});
