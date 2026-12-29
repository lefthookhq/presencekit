/**
 * a flag that carries a number or a word is read, never coerced.
 *
 * Measured before the change (two owners not needed — one process, one fixture):
 *  - `import <a> <b> --min-interval abc` → exit 0, both imported, **79 ms** where the documented
 *    default took **2068 ms**: `Number('abc')` is NaN, the rate limiter's `gap > 0` was false, and
 *    politeness — the thing the README promises — was off with nothing on stderr;
 *  - `import <a> --check-links abc --json` → exit 0 and `content.no-dead-links` came back
 *    `ok: null, "link resolution is not enabled (set a LinkChecker and a per-check link budget)"`,
 *    i.e. a check the caller asked for was silently not run;
 *  - `serve --port abc` → `RangeError [ERR_SOCKET_BAD_PORT] … Received type number (NaN)` and a stack,
 *    exit 1;
 *  - `--mode own_listing` (the underscore typo) and `--link-scope everywhere` were silently replaced by
 *    the defaults.
 *
 * Every case now answers one line, exit 2, before any fetch, write or bind. The contrast cases
 * (`--min-interval 0`, `--check-links 2`, `--mode own-listing`, `--link-scope all`) still work, so the
 * refusal is not a blanket ban on the flags.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'dist', 'cli', 'main.js');

const PAGE = (name) => `<!doctype html><html><head><title>${name}</title>
<meta name="description" content="${name} partner programme.">
<link rel="canonical" href="https://example.test/${name.toLowerCase()}"></head>
<body><h1>${name}</h1><p>${name} runs a partner programme with a public directory.</p>
<p><a href="/links/ok">ok</a> <a href="/links/bad">bad</a></p></body></html>`;

function fixture() {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    if (req.url === '/links/ok') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>ok</title>');
      return;
    }
    if (req.url === '/links/bad') {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<title>gone</title>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(PAGE('Acme Partners'));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        hits,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// `spawn`, not `spawnSync`: the fixture lives in this process, so a blocking child would deadlock it
//.
function runCli(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...(options.env ?? {}) },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), options.killAfterMs ?? 15_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, out, err, lines: err.trim().split('\n').filter(Boolean) });
    });
  });
}

function storeDir() {
  return mkdtempSync(join(tmpdir(), 'pk-flags-'));
}

function assertUsage(refusal, flag) {
  assert.equal(refusal.code, 2, `${flag}: expected exit 2, got ${refusal.code} (stderr: ${refusal.err})`);
  assert.equal(refusal.lines.length, 1, `${flag}: expected one line on stderr, got ${refusal.lines.length}: ${refusal.err}`);
  assert.ok(!/^\s+at /.test(refusal.err), `${flag}: stderr must not be a stack trace: ${refusal.err}`);
  assert.ok(refusal.lines[0].includes(flag), `${flag}: the sentence must name the flag: ${refusal.lines[0]}`);
}

test('a numeric flag is read, not coerced: --min-interval, --check-links, --port', async () => {
  const fx = await fixture();
  try {
    for (const [flag, bad, words] of [
      ['--min-interval', 'abc', /not a number/],
      ['--min-interval', '2.5', /whole number of ms/],
      ['--min-interval', '-1', /at least 0 ms/],
      ['--check-links', 'abc', /not a number/],
      ['--check-links', '-2', /at least 0 links/],
      ['--check-links', '1.5', /whole number of links/],
      ['--min-interval', '', /not a number/],
    ]) {
      const store = storeDir();
      const refusal = await runCli(['import', `${fx.base}/one`, flag, bad, '--store', `fs:${store}`]);
      assertUsage(refusal, flag);
      assert.match(refusal.lines[0], words, `${flag} ${JSON.stringify(bad)}: ${refusal.lines[0]}`);
      // Nothing was fetched and nothing was stored: a flag read happens before the door opens.
      assert.deepEqual(fx.hits, [], `${flag} ${JSON.stringify(bad)}: fetched ${fx.hits.join(', ')}`);
      assert.ok(!existsSync(join(store, 'listings.json')), `${flag} ${JSON.stringify(bad)}: wrote a store`);
    }

    // `--port` on serve: same rule, before the store is opened or a socket is bound.
    for (const [bad, words] of [
      ['abc', /not a number/],
      ['70000', /between 0 and 65535/],
      ['2.5', /whole number/],
      ['-1', /between 0 and 65535/],
    ]) {
      const refusal = await runCli(['serve', '--store', 'memory', '--token', 't1:owner1', '--port', bad]);
      assertUsage(refusal, '--port');
      assert.match(refusal.lines[0], words, `--port ${bad}: ${refusal.lines[0]}`);
      assert.ok(!/RangeError|ERR_SOCKET_BAD_PORT/.test(refusal.err), `--port ${bad}: still a socket error`);
    }
  } finally {
    await fx.close();
  }
});

test('--mode and --link-scope are words from one table, and a typo is answered', async () => {
  const fx = await fixture();
  try {
    for (const [flag, bad, words] of [
      ['--mode', 'own_listing', /own-listing, third-party/],
      ['--mode', 'own', /own-listing, third-party/],
      ['--mode', '', /own-listing, third-party/],
      ['--link-scope', 'everywhere', /same-host, all/],
      ['--link-scope', 'same_host', /same-host, all/],
    ]) {
      const store = storeDir();
      const refusal = await runCli(['import', `${fx.base}/one`, flag, bad, '--store', `fs:${store}`]);
      assertUsage(refusal, flag);
      assert.match(refusal.lines[0], words, `${flag} ${JSON.stringify(bad)}: ${refusal.lines[0]}`);
      assert.deepEqual(fx.hits, [], `${flag} ${JSON.stringify(bad)}: fetched`);
      assert.ok(!existsSync(join(store, 'listings.json')), `${flag} ${JSON.stringify(bad)}: wrote a store`);
    }

    // The correct words still work, and they still mean something: `--check-links 2
    // --link-scope all` resolves links (the check is applicable, not `ok: null`), while the default
    // budget leaves it inapplicable. `--mode own-listing` is accepted and imports.
    const withLinks = storeDir();
    const resolved = await runCli([
      'import', `${fx.base}/one`, '--check-links', '2', '--link-scope', 'all', '--json', '--store', `fs:${withLinks}`,
    ]);
    assert.equal(resolved.code, 0, resolved.err);
    const health = JSON.parse(resolved.out)[0].health;
    const linkCheck = health.find((axis) => axis.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
    assert.notEqual(linkCheck.ok, null, `--check-links 2 did not resolve links: ${JSON.stringify(linkCheck)}`);

    const own = storeDir();
    const ownRun = await runCli(['import', `${fx.base}/one`, '--mode', 'own-listing', '--store', `fs:${own}`]);
    assert.equal(ownRun.code, 0, ownRun.err);
    assert.ok(existsSync(join(own, 'listings.json')), '--mode own-listing did not import');
  } finally {
    await fx.close();
  }
});

test('the defaults are unchanged: no flag is a fetch with the documented politeness', async () => {
  const fx = await fixture();
  try {
    const store = storeDir();
    const started = Date.now();
    const run = await runCli(['import', `${fx.base}/one`, `${fx.base}/two`, '--store', `fs:${store}`]);
    const elapsed = Date.now() - started;
    assert.equal(run.code, 0, run.err);
    // One request per host per second is still the default: two pages on one host = at least one wait.
    assert.ok(elapsed >= 900, `default run took ${elapsed} ms — politeness is off by default`);

    // `--min-interval 0` is the documented off switch (the test suites use it) and it still works.
    const fast = storeDir();
    const quick = await runCli(['import', `${fx.base}/one`, `${fx.base}/two`, '--min-interval', '0', '--store', `fs:${fast}`]);
    assert.equal(quick.code, 0, quick.err);

    // `serve --port 0` still starts and the CLI prints the port it got (the OS assigns one).
    const served = await runCli(['serve', '--store', 'memory', '--token', 't1:owner1', '--port', '0'], { killAfterMs: 4000 });
    assert.equal(served.signal, 'SIGKILL', `serve did not start: ${served.err}`);
    assert.match(served.out, /on http:\/\/127\.0\.0\.1:\d+/, served.out);
    assert.match(served.out, /openapi: http:\/\/127\.0\.0\.1:\d+\/openapi\.json/, served.out);
  } finally {
    await fx.close();
  }
});
