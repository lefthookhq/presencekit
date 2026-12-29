/**
 * an error page is not the listing, on the content axis too.
 *
 * The `allowed` axis already handles this rule. On a non-2xx observation the four
 * fact-shaped rows are `inapplicable` and `allowed.reachable` carries the verdict. The `content`
 * axis kept grading the error page's own body. Measured on a real fixture before this fix — a 404
 * whose whole body was `<title>Not Found</title>` and one `<h1>`:
 *
 *   content: degraded (60)
 *     content.title-present        ok=true  w=2  "Not Found"          ← a pass over a robot title
 *     content.description-length   ok=false w=2  description 0 chars  ← a failure about copy a dead
 *                                                                      page never had
 *     content.canonical-matches    ok=null  w=2  no canonical link
 *     content.no-dead-links        ok=null  w=1  every link is the page itself
 *     content.no-stale-years       ok=true  w=1
 *     content.page-stable          ok=true  w=0  page unchanged
 *
 * Every row is a statement about an error page. Now `content.readable` carries the verdict the way
 * `allowed.reachable` does (weight 3, `ok: false`, naming the status), and every document row —
 * title, description, canonical, links, stale claims, approved copy, and `page-stable` — is
 * `ok: null` + `inapplicable`, so the axis reads `unhealthy (0)` instead of grading one deleted page
 * against another's copy. A page that answers is byte-identical; an access refusal is still a
 * refusal (`content.readable: ok null, blocked`), not a failure; and a 404 that serves a PDF still
 * reports the unsupported format once, exactly as the `allowed` axis does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  HttpFetcher,
  HttpLinkChecker,
  MemoryStore,
  PresenceEngine,
  nextStepFor,
} from '../dist/index.js';

/* ------------------------------------------------------------------ fixtures */

const page = (body, { title = 'Acme Partner Program' } = {}) =>
  `<!doctype html><html><head><title>${title}</title>` +
  `<meta name="description" content="Run every partner program from one place, with a real partner portal, co-marketing and a clean revenue share.">` +
  `</head><body><h1>Acme Partner Program</h1>${body}</body></html>`;

const ERROR_BODY = '<title>Not Found</title><h1>Not Found</h1><p>The page you asked for is gone.</p>';

let SITE;

async function startSite() {
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nAllow: /\n');
    }
    if (path === '/missing') {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(ERROR_BODY);
    }
    if (path === '/boom') {
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(ERROR_BODY);
    }
    if (path === '/refused') {
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(ERROR_BODY);
    }
    if (path === '/missing.pdf') {
      res.writeHead(404, { 'content-type': 'application/pdf' });
      return res.end('%PDF-1.4\n% not really, but the type is what matters here\n');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(page('<p>Join the Acme partner program and grow with us.</p>'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  SITE = { base: `http://127.0.0.1:${server.address().port}`, server };
}

test.before(startSite);
test.after(() => new Promise((resolve) => SITE.server.close(resolve)));

function engineFor() {
  const fetcher = new HttpFetcher({ minIntervalMs: 0 });
  return new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    linkChecker: new HttpLinkChecker(fetcher),
    linkBudget: 5,
  });
}

async function inspect({ path, type = 'partner_directory', recheck = false } = {}) {
  const engine = engineFor();
  const [imported] = await engine.importUrls([`${SITE.base}${path}`], { ownerId: 'me', type });
  let result = imported;
  if (recheck) {
    [result] = await engine.check({ ownerId: 'me', ids: [imported.listing.id] });
  }
  return { health: result.health, listing: result.listing };
}

function row(health, id) {
  for (const score of health) {
    const found = score.checks.find((check) => check.id === id);
    if (found) return found;
  }
  return undefined;
}

function axis(health, name) {
  return health.find((score) => score.axis === name);
}

const DOCUMENT_ROWS = [
  'content.title-present',
  'content.description-length',
  'content.canonical-matches',
  'content.no-dead-links',
  'content.no-stale-years',
  'content.approved-copy',
];

/* ------------------------------------------------------------------ the defect */

test("a 404's title is not the listing's, on every type", async () => {
  for (const type of ['partner_directory', 'review_site', 'other']) {
    const { health } = await inspect({ path: '/missing', type });

    const readable = row(health, 'content.readable');
    assert.equal(readable.ok, false, `${type}: the page did not answer`);
    assert.equal(readable.weight, 3);
    assert.equal(readable.detail, 'HTTP 404: the page did not answer, so there is no document to grade');
    assert.deepEqual(readable.evidence, { status: 404 });

    for (const id of DOCUMENT_ROWS) {
      const found = row(health, id);
      assert.ok(found, `${type}: ${id} is still reported, so the row does not vanish silently`);
      assert.equal(found.ok, null, `${type}: ${id} cannot be answered from an error page`);
      assert.equal(found.inapplicable, true, `${type}: ${id} must not hold the axis at unknown`);
      assert.doesNotMatch(found.detail, /Not Found/, `${type}: ${id} does not read the robot title`);
    }

    const content = axis(health, 'content');
    assert.equal(content.status, 'unhealthy', `${type}: a dead page has no healthy content`);
    assert.equal(content.score, 0);
    assert.equal(content.checks.some((c) => c.detail === 'Not Found'), false);
  }
});

test('the 404 row names the status it saw, and page-stable is not claimed about an error page', async () => {
  // A second check, so a previous observation exists and `page-stable` would otherwise fire.
  const { health } = await inspect({ path: '/missing', recheck: true });
  assert.match(row(health, 'content.title-present').detail, /the page did not answer \(HTTP 404\)/);
  assert.equal(row(health, 'content.page-stable'), undefined, 'a hash of an error page is not drift');
  assert.equal(row(health, 'content.deeplink-intact'), undefined);
});

test('a 500 is the same finding, with its own status', async () => {
  const { health } = await inspect({ path: '/boom' });
  assert.equal(row(health, 'content.readable').ok, false);
  assert.match(row(health, 'content.readable').detail, /^HTTP 500:/);
  assert.equal(axis(health, 'content').status, 'unhealthy');
});

test('the next step names the dead URL, not a title', async () => {
  const { health, listing } = await inspect({ path: '/missing' });
  const step = nextStepFor({ listing, health });
  assert.equal(step.stage, 'fix');
  assert.match(step.action, /allowed\.reachable: HTTP 404/);
  assert.doesNotMatch(step.action, /Not Found/);
});

/* ------------------------------------------------------------------ the paths that must not move */

test('a page that answers keeps every content row it had', async () => {
  const { health } = await inspect({ path: '/listing', recheck: true });
  const title = row(health, 'content.title-present');
  assert.equal(title.ok, true);
  assert.equal(title.detail, 'Acme Partner Program');
  assert.equal(title.inapplicable, undefined);

  const description = row(health, 'content.description-length');
  assert.equal(description.ok, true);
  assert.match(description.detail, /^description \d+ chars$/);

  assert.equal(row(health, 'content.readable'), undefined, 'a 200 has no reachability row on content');

  const ids = axis(health, 'content').checks.map((c) => c.id);
  for (const id of ['content.title-present', 'content.description-length', 'content.canonical-matches', 'content.no-dead-links', 'content.no-stale-years', 'content.page-stable']) {
    assert.ok(ids.includes(id), `${id} is still graded on a page that answered`);
  }
});

test('an access refusal is still a refusal, not a failure', async () => {
  const { health } = await inspect({ path: '/refused' });
  const content = axis(health, 'content');
  assert.equal(content.status, 'blocked');
  assert.equal(content.checks.length, 1);
  const readable = row(health, 'content.readable');
  assert.equal(readable.ok, null);
  assert.equal(readable.blocked, true);
  assert.equal(row(health, 'content.title-present'), undefined, 'a refused page never had a document');
});

test('a 404 that serves a PDF still reports the unsupported format once', async () => {
  const { health } = await inspect({ path: '/missing.pdf' });
  const content = axis(health, 'content');
  assert.equal(content.checks.length, 1);
  const format = row(health, 'content.format-supported');
  assert.equal(format.ok, false);
  assert.match(format.detail, /non-HTML content type \(application\/pdf\)/);
  assert.equal(row(health, 'content.readable'), undefined, 'the format branch wins this observation');
});
