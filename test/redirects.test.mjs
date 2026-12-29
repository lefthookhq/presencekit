// Redirects are part of a fetch, so robots.txt is part of every hop.
//
// Measured before the fix, on the built CLI against a real http fixture: an allowed `/go` that
// answered `302 → /private/secret` was fetched (`A /robots.txt`, `A /go`, `A /private/secret`, exit
// 0, a listing stored from the disallowed page), and a cross-origin hop never asked the destination
// host for its robots.txt at all (`A /robots.txt`, `A /cross`, `B /landing` — no `B /robots.txt`).
// Cause: `redirect: 'follow'` lets undici walk the chain invisibly, so `robotsRefusal` only ever saw
// the requested URL.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  HttpFetcher,
  RedirectError,
  RobotsRefusalError,
  MAX_REDIRECTS,
} from '../dist/index.js';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

const PAGE = (name) =>
  `<!doctype html><html><head><title>${name}</title><meta name="description" content="${name} page"></head><body><h1>${name}</h1></body></html>`;

/** A fixture whose routes are `[status, headersMap, body]`; every request is recorded. */
async function fixture(routes) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    const route = routes[req.url];
    if (!route) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('not found');
      return;
    }
    const [status, headers, body] = route;
    res.writeHead(status, headers);
    res.end(body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    hits,
    pages: () => hits.filter((hit) => hit !== '/robots.txt'),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const robots = (body) => [200, { 'content-type': 'text/plain' }, body];
const html = (name) => [200, { 'content-type': 'text/html' }, PAGE(name)];
const redirect = (location) => [302, { location }, ''];

function fetcher(extra = {}) {
  return new HttpFetcher({ minIntervalMs: 0, ...extra });
}

// ---------------------------------------------------------------------------------------------
// The rule: every URL that gets a request has had its origin's robots.txt read first.
// ---------------------------------------------------------------------------------------------

test('redirects: a 302 into a disallowed path is refused, and the target is never requested', async () => {
  const a = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /private/\n'),
    '/go': redirect('/private/secret'),
    '/private/secret': html('Private secret'),
  });
  try {
    await assert.rejects(
      () => fetcher().fetch({ url: `${a.base}/go`, mode: 'third-party' }),
      (error) => {
        assert.ok(error instanceof RobotsRefusalError, `expected a RobotsRefusalError, got ${error.name}`);
        assert.match(error.message, /blocked by robots\.txt: .*\/private\/secret — "Disallow: \/private\/"/);
        return true;
      },
    );
    // The allowed hop was fetched; the disallowed one was not.
    assert.deepEqual(a.pages(), ['/go'], `the disallowed target was requested: ${JSON.stringify(a.hits)}`);
  } finally {
    await a.close();
  }
});

test('redirects: a cross-origin hop asks the destination host for its robots.txt first', async () => {
  const b = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /\n'),
    '/landing': html('Other origin'),
  });
  const a = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /private/\n'),
    '/cross': redirect(`${b.base}/landing`),
  });
  try {
    await assert.rejects(
      () => fetcher().fetch({ url: `${a.base}/cross`, mode: 'third-party' }),
      /blocked by robots\.txt: http:\/\/127\.0\.0\.1:\d+\/landing — "Disallow: \/"/,
    );
    assert.deepEqual(b.hits, ['/robots.txt'], `the destination host was crawled unasked: ${JSON.stringify(b.hits)}`);
    assert.deepEqual(a.pages(), ['/cross']);
  } finally {
    await a.close();
    await b.close();
  }
});

test('redirects: an allowed chain is followed, finalUrl and every hop are recorded', async () => {
  const a = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /nothing\n'),
    '/old': redirect('/middle'),
    '/middle': redirect('./final/'),
    '/final/': html('Final page'),
  });
  try {
    const result = await fetcher().fetch({ url: `${a.base}/old`, mode: 'third-party' });
    assert.equal(result.status, 200);
    assert.equal(result.url, `${a.base}/old`, 'the pinned URL is what was asked for');
    assert.equal(result.finalUrl, `${a.base}/final/`);
    assert.deepEqual(result.redirects, [`${a.base}/middle`, `${a.base}/final/`]);
    assert.deepEqual(a.pages(), ['/old', '/middle', '/final/']);
    assert.deepEqual(a.hits, ['/robots.txt', '/old', '/middle', '/final/'], 'robots once, then each hop');
  } finally {
    await a.close();
  }
});

test('redirects: own-listing mode follows the chain without reading robots (the same rule as the first URL)', async () => {
  const a = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /\n'),
    '/go': redirect('/private/secret'),
    '/private/secret': html('Own page'),
  });
  try {
    const result = await fetcher().fetch({ url: `${a.base}/go`, mode: 'own-listing' });
    assert.equal(result.status, 200);
    assert.equal(result.finalUrl, `${a.base}/private/secret`);
    assert.deepEqual(a.hits, ['/go', '/private/secret'], 'no robots.txt in own-listing mode');
  } finally {
    await a.close();
  }
});

// ---------------------------------------------------------------------------------------------
// A chain that cannot be walked is a sentence, not three rounds of undici's "redirect count
// exceeded" and not a retry storm.
// ---------------------------------------------------------------------------------------------

test('redirects: a loop is one named error after one request per hop', async () => {
  const a = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /nothing\n'),
    '/loop': redirect('/loop'),
  });
  try {
    await assert.rejects(
      () => fetcher().fetch({ url: `${a.base}/loop`, mode: 'third-party' }),
      (error) => {
        assert.ok(error instanceof RedirectError, `expected a RedirectError, got ${error.name}`);
        assert.match(error.message, /redirect loop at .*\/loop/);
        return true;
      },
    );
    assert.deepEqual(a.pages(), ['/loop'], 'a loop is detected before the second request');
  } finally {
    await a.close();
  }
});

test(`redirects: more than ${MAX_REDIRECTS} hops is refused by name, with exactly ${MAX_REDIRECTS + 1} requests`, async () => {
  const routes = { '/robots.txt': robots('User-agent: *\nDisallow: /nothing\n') };
  for (let i = 0; i <= MAX_REDIRECTS + 2; i += 1) routes[`/r${i}`] = redirect(`/r${i + 1}`);
  routes[`/r${MAX_REDIRECTS + 3}`] = html('too far');
  const a = await fixture(routes);
  try {
    await assert.rejects(
      () => fetcher().fetch({ url: `${a.base}/r0`, mode: 'third-party' }),
      /more than 5 redirects from .*\/r0 \(last hop: .*\/r5\)/,
    );
    assert.equal(a.pages().length, MAX_REDIRECTS + 1, `requests: ${JSON.stringify(a.pages())}`);
  } finally {
    await a.close();
  }
});

test('redirects: an unreadable Location is a sentence naming the hop, not a URL parse stack', async () => {
  const a = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /nothing\n'),
    '/bad': [302, { location: 'http://[' }, ''],
  });
  try {
    await assert.rejects(
      () => fetcher().fetch({ url: `${a.base}/bad`, mode: 'third-party' }),
      /redirect to an unreadable location \("http:\/\/\["\) at .*\/bad/,
    );
  } finally {
    await a.close();
  }
});

test('redirects: a 3xx with no Location is reported as the answer it is', async () => {
  const a = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /nothing\n'),
    '/teapot': [302, {}, ''],
  });
  try {
    const result = await fetcher().fetch({ url: `${a.base}/teapot`, mode: 'third-party' });
    assert.equal(result.status, 302);
    assert.deepEqual(result.redirects, []);
  } finally {
    await a.close();
  }
});

// ---------------------------------------------------------------------------------------------
// End to end through the CLI: the reader is told the rule, no listing is stored, and the page the
// site disallowed is never requested.
// ---------------------------------------------------------------------------------------------

test('redirects: the CLI refuses an import that redirects into a disallowed path', async () => {
  const a = await fixture({
    '/robots.txt': robots('User-agent: *\nDisallow: /private/\n'),
    '/go': redirect('/private/secret'),
    '/private/secret': html('Private secret'),
  });
  const store = mkdtempSync(join(tmpdir(), 'pk-redirect-'));
  try {
    const result = await new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [CLI, 'import', `${a.base}/go`, '--store', `fs:${store}`, '--json'],
        { env: { ...process.env, NODE_NO_WARNINGS: '1' } },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

    assert.equal(result.code, 1, result.stdout + result.stderr);
    const rows = JSON.parse(result.stdout);
    const row = Array.isArray(rows) ? rows[0] : rows;
    assert.equal(row.observation, null, 'a refused fetch produced no observation');
    assert.match(row.error, /blocked by robots\.txt: .*\/private\/secret — "Disallow: \/private\/"/);
    assert.deepEqual(a.pages(), ['/go'], `the disallowed target was requested: ${JSON.stringify(a.hits)}`);

    // The refusal is classified the same way the first-URL refusal is, so a host's surface can show
    // "policy", not "site is down".
    const shown = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, 'show', row.listing.id, '--store', `fs:${store}`, '--json'], {
        env: { ...process.env, NODE_NO_WARNINGS: '1' },
      });
      let stdout = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.on('close', (code) => resolve({ code, stdout }));
    });
    const detail = JSON.parse(shown.stdout);
    assert.equal(detail.events.at(-1).data.reason, 'policy-blocked', shown.stdout);
    assert.equal(detail.observations.length, 0);
  } finally {
    await a.close();
    rmSync(store, { recursive: true, force: true });
  }
});
