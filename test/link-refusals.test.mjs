/**
 * a link the check was not allowed to read is not a broken link.
 *
 * Measured before the fix, on a page linking to (1) a host whose `robots.txt` disallows everything,
 * (2) a page that answers `403`, (3) a genuinely dead `404`: `content.no-dead-links` read
 * `3 of 3 link(s) broken (1 unreachable)` — the robots-refused URL was **never requested**, and the
 * `403` is the same "exists, not readable from here" the kernel already recognises on the listing's
 * own `allowed` axis. One dead link became three.
 *
 * Contract now: `LinkResolution.ok` is tri-state. `false` means the target answered badly (or could
 * not be reached at all); `null` means nothing was learned — robots refusal, access-refused status,
 * or the link check itself throwing — and the health row names it beside the result.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpLinkChecker, computeHealth, extractFacts, PresenceEngine, MemoryStore } from '../dist/index.js';

const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

/* ------------------------------------------------------------------ unit: the adapter */

function response(url, status) {
  return {
    url,
    finalUrl: url,
    status,
    headers: {},
    body: '',
    bytes: 0,
    fetchedAt: 'x',
    durationMs: 1,
    redirects: [],
    attempts: 1,
  };
}

test('the adapter keeps refusals out of `ok: false`: robots, access walls, and real answers', async () => {
  const fetcher = {
    async fetch(request) {
      const tail = request.url.split('/').pop();
      if (tail === 'blocked') {
        const error = new Error('blocked by robots.txt: https://a.example/blocked — "Disallow: /"');
        error.name = 'RobotsRefusalError';
        throw error;
      }
      if (tail === 'loop') {
        const error = new Error('redirect loop at https://a.example/loop');
        error.name = 'RedirectError';
        throw error;
      }
      if (tail === 'boom') throw new Error('connect ECONNRESET');
      if (tail === 'signin') return response(request.url, 403);
      if (tail === 'legal') return response(request.url, 451);
      if (tail === 'dead') return response(request.url, 404);
      if (tail === 'broken') return response(request.url, 500);
      return response(request.url, 200);
    },
  };
  const results = await new HttpLinkChecker(fetcher).check([
    'https://a.example/ok',
    'https://a.example/dead',
    'https://a.example/broken',
    'https://a.example/blocked',
    'https://a.example/signin',
    'https://a.example/legal',
    'https://a.example/boom',
    'https://a.example/loop',
  ]);
  const byName = Object.fromEntries(results.map((r) => [r.url.split('/').pop(), r]));

  assert.deepEqual(
    [byName.ok.ok, byName.dead.ok, byName.broken.ok],
    [true, false, false],
    'a 2xx is a pass; a 4xx/5xx is broken',
  );
  assert.equal(byName.blocked.ok, null, 'a robots refusal was never requested, so it is not broken');
  assert.equal(byName.blocked.reason, 'robots');
  assert.equal(byName.blocked.status, null);
  assert.match(byName.blocked.error, /blocked by robots\.txt/);
  assert.equal(byName.signin.ok, null, 'a 403 is a wall, not a dead link');
  assert.equal(byName.signin.reason, 'access-refused');
  assert.equal(byName.signin.status, 403, 'the status that answered is kept');
  assert.equal(byName.legal.ok, null, '451 is a legal block, not a broken link');
  assert.equal(byName.boom.ok, false, 'a transport failure is genuinely unreachable');
  assert.equal(byName.boom.reason, 'unreachable');
  assert.equal(byName.loop.ok, false, 'a redirect loop is a link a browser cannot follow either');
});

/* ------------------------------------------------------------------ unit: the health row */

function listing(overrides = {}) {
  return {
    id: 'lst_test',
    url: 'https://directory.example.com/partners/acme',
    type: 'partner_directory',
    name: 'Acme',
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

function observation() {
  const html =
    '<title>Acme partner program</title>' +
    '<meta name="description" content="A partner program for ecosystem software companies with a generous revenue share and co-marketing.">' +
    '<img src="/logo.png"><a href="/a">a</a>';
  return {
    id: 'obs_1',
    listingId: 'lst_test',
    url: 'https://directory.example.com/partners/acme',
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html',
    bytes: html.length,
    contentHash: 'h1',
    facts: extractFacts(html, 'https://directory.example.com/partners/acme'),
    fetch: { mode: 'third-party', finalUrl: 'https://directory.example.com/partners/acme', attempts: 1, redirects: [], durationMs: 1, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

function linkCheck(links) {
  const scores = computeHealth({
    listing: listing(),
    observation: observation(),
    links,
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  return scores.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
}

test('health: one dead link beside two refusals reads as one, and the refusals are named', () => {
  const check = linkCheck([
    { url: 'https://x.example/ok', status: 200, ok: true },
    { url: 'https://x.example/dead', status: 404, ok: false },
    { url: 'https://x.example/blocked', status: null, ok: null, reason: 'robots' },
    { url: 'https://x.example/signin', status: 403, ok: null, reason: 'access-refused' },
  ]);
  assert.equal(check.ok, false);
  assert.equal(
    check.detail,
    '1 of 4 link(s) broken, 1 link(s) refused by robots.txt (never requested), 1 link(s) behind an access wall (401/403/451/sign-in)',
  );
  assert.deepEqual(check.evidence.broken, [{ url: 'https://x.example/dead', status: 404 }]);
  assert.deepEqual(check.evidence.refused, [
    { url: 'https://x.example/blocked', status: null, reason: 'robots' },
    { url: 'https://x.example/signin', status: 403, reason: 'access-refused' },
  ]);
});

test('health: when every link was refused the check is unknown — nothing was read, so nothing is broken', () => {
  const refused = [
    { url: 'https://x.example/blocked', status: null, ok: null, reason: 'robots' },
    { url: 'https://x.example/signin', status: 403, ok: null, reason: 'access-refused' },
  ];
  const check = linkCheck(refused);
  assert.equal(check.ok, null, 'not a pass, not a failure');
  assert.match(check.detail, /^no outbound link resolved: .*nothing was read, so nothing is broken$/);
  assert.deepEqual(check.evidence.broken, []);

  // A refused link cannot move the score: the axis no longer counts it, where a broken one did.
  const refusedScores = computeHealth({ listing: listing(), observation: observation(), links: refused, now: () => new Date('2026-12-08T12:00:00.000Z') });
  const brokenScores = computeHealth({
    listing: listing(),
    observation: observation(),
    links: [{ url: 'https://x.example/dead', status: 404, ok: false }],
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  const contentOf = (scores) => scores.find((s) => s.axis === 'content');
  // A broken link answers the question; a refused one does not. So the broken case scores, and the
  // refused case has no score at all — unknown, not "better than broken".
  assert.equal(contentOf(refusedScores).status, 'unknown');
  assert.equal(contentOf(refusedScores).score, null);
  assert.notEqual(contentOf(brokenScores).score, null);
});

test('engine: a link checker that throws is an unavailable check, not a page full of dead links', async () => {
  const html =
    '<title>Acme partner program</title>' +
    '<meta name="description" content="A partner program for ecosystem software companies with a generous revenue share and co-marketing.">' +
    '<img src="/logo.png"><a href="https://other.example/a">a</a><a href="https://other.example/b">b</a>';
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url,
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: html,
          bytes: html.length,
          fetchedAt: '2026-12-08T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    linkChecker: {
      name: 'exploding-checker',
      async check() {
        throw new Error('checker unavailable');
      },
    },
    linkBudget: 3,
    linkScope: 'all',
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls(['https://directory.example.com/partners/acme'], { ownerId: 'owner-1' });
  const check = result.health.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
  assert.equal(check.ok, null, 'an outage in the checker is not a dead link on the page');
  assert.match(check.detail, /the link check itself failed/);
  assert.deepEqual(check.evidence.broken, []);
});

/* ------------------------------------------------------------------ end to end over a real network */

async function serve(routes) {
  return new Promise((resolve) => {
    const hits = [];
    const server = createServer((req, res) => {
      hits.push({ host: server.label, path: req.url });
      const route = routes[req.url];
      if (!route) {
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end('<title>404</title>');
        return;
      }
      route(res);
    });
    server.listen(0, '127.0.0.1', () => {
      server.label = String(server.address().port);
      resolve({ server, hits, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function page(links) {
  return (res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      `<!doctype html><html><head><title>Acme partner program</title>
<meta name="description" content="A partner program for ecosystem software companies with a generous revenue share and co-marketing.">
</head><body><h1>Acme partner program</h1><img src="/logo.png" alt="Acme">
${links.map((href) => `<a href="${href}">link</a>`).join('\n')}
</body></html>`,
    );
  };
}

async function importOne(url, dir) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [CLI, 'import', url, '--store', `fs:${dir}`, '--check-links', '5', '--link-scope', 'all', '--min-interval', '0', '--json'],
      { env: { ...process.env, NODE_NO_WARNINGS: '1' } },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => {
      let parsed = null;
      try {
        parsed = JSON.parse(out);
      } catch {
        parsed = null;
      }
      resolve({ code, out, err, parsed });
    });
  });
}

test('CLI end to end: a robots refusal and a sign-in wall do not become broken links', async () => {
  const blockAll = await serve({
    '/robots.txt': (res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('User-agent: *\nDisallow: /\n');
    },
    '/blocked': page([]),
  });
  const mixed = await serve({
    '/robots.txt': (res) => {
      res.writeHead(404);
      res.end('');
    },
    '/private': (res) => {
      res.writeHead(403, { 'content-type': 'text/html' });
      res.end('<title>Sign in</title>');
    },
    // `/dead` is deliberately not registered: the server answers 404 for it.
  });
  const home = await serve({
    '/robots.txt': (res) => {
      res.writeHead(404);
      res.end('');
    },
    '/listing': page([`${blockAll.base}/blocked`, `${mixed.base}/private`, `${mixed.base}/dead`]),
    '/clean': page([`${blockAll.base}/blocked`, `${mixed.base}/private`]),
  });

  const dir = await mkdtemp(join(tmpdir(), 'presencekit-link-refusals-'));
  try {
    const first = await importOne(`${home.base}/listing`, dir);
    assert.equal(first.code, 0, first.err);
    const health = first.parsed[0].health;
    const check = health.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
    assert.equal(check.ok, false);
    assert.match(check.detail, /^1 of 3 link\(s\) broken/);
    assert.match(check.detail, /1 link\(s\) refused by robots\.txt \(never requested\)/);
    assert.match(check.detail, /1 link\(s\) behind an access wall/);
    assert.deepEqual(check.evidence.broken.map((b) => b.url), [`${mixed.base}/dead`]);

    // The robots-refused URL was never requested: only that origin's robots.txt was read.
    const blockHits = blockAll.hits.filter((hit) => hit.path !== '/robots.txt');
    assert.deepEqual(
      blockHits,
      [],
      `blocked origin was only asked for robots.txt, got ${JSON.stringify(blockHits)}`,
    );

    // Every outbound link on the clean page is refused: the check is unknown, not failed.
    const second = await importOne(`${home.base}/clean`, dir);
    assert.equal(second.code, 0, second.err);
    const clean = second.parsed[0].health.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.no-dead-links');
    assert.equal(clean.ok, null);
    assert.match(clean.detail, /nothing was read, so nothing is broken/);
    assert.deepEqual(clean.evidence.broken, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
    home.server.close();
    mixed.server.close();
    blockAll.server.close();
  }
});
