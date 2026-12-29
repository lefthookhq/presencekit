/**
 * a no-content response is not a listing.
 *
 * Reproduced with `loop/presence/observation-proof.mjs` against `main` `e423995`: a 204 answered with
 * generic marketplace markup (a shell with no listing on it) was graded `content: healthy`, and on the
 * next check every fact of the real page was reported as drift:
 *
 *   204 failure    degraded/healthy/unknown   httpStatus,name,title,description,claims
 *   204 restored   healthy/healthy/unknown    httpStatus,name,title,description,claims
 *
 * A 204 (and 205) carries no representation, so nothing on the wire is the document — even when bytes
 * arrive. `isNoContentStatus` now marks the observation (`noContent: true`, `facts` empty, no snapshot),
 * the `content` axis carries one blocked row naming the status, the `allowed` axis keeps reachability
 * and the record but leaves every rule `inapplicable` behind a blocked row, `diffFacts` compares only
 * the availability change, and an import of one verifies nothing. A 200 is byte-identical.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HttpFetcher, MemoryStore, PresenceEngine, diffFacts, nextStepFor } from '../dist/index.js';

/* ------------------------------------------------------------------ fixtures */

const GOOD = '<title>Field Studio</title><h1>Field Studio</h1>' +
  '<meta name="description" content="Field Studio builds useful accounting integrations for boutique consulting teams.">';

const GENERIC = '<title>Partner Directory</title><h1>The Customer Platform</h1>' +
  '<meta name="description" content="Discover thousands of products from the global directory of business tools.">' +
  '<p>Profile not found. Back to Marketplace.</p>';

const PAGE = (title) =>
  `<!doctype html><html><head><title>${title}</title>` +
  `<meta name="description" content="Run every partner program from one place, with a real partner portal, co-marketing and a clean revenue share.">` +
  `</head><body><h1>${title}</h1></body></html>`;

let SITE;

async function startSite() {
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nAllow: /\n');
    }
    if (path === '/empty' || path === '/reset') {
      // Node sends no body with a 204/205, which is what a real origin does too.
      res.writeHead(path === '/empty' ? 204 : 205, { 'content-type': 'text/html; charset=utf-8' });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(PAGE('Acme Partner Program'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  SITE = { base: `http://127.0.0.1:${server.address().port}`, server };
}

test.before(startSite);
test.after(() => new Promise((resolve) => SITE.server.close(resolve)));

/** A fetcher that answers from a script, so a body can be attached to a 204 (a real origin cannot). */
function scriptedFetcher(steps) {
  let call = 0;
  return {
    calls: () => call,
    async fetch({ url }) {
      const step = steps[Math.min(call++, steps.length - 1)];
      return {
        url,
        finalUrl: url,
        status: step.status,
        headers: { 'content-type': 'text/html' },
        bytes: step.body.length,
        body: step.body,
        attempts: 1,
        redirects: [],
        durationMs: 1,
        fetchedAt: new Date(1700000000000 + call * 1000).toISOString(),
      };
    },
  };
}

function engineFor(fetcher) {
  const store = new MemoryStore();
  return { engine: new PresenceEngine({ store, fetcher }), store };
}

function axis(health, name) {
  return health.find((score) => score.axis === name);
}

function row(health, id) {
  for (const score of health) {
    const found = score.checks.find((check) => check.id === id);
    if (found) return found;
  }
  return undefined;
}

function contentFieldNames(changes) {
  return changes.filter((change) => change.field !== 'httpStatus' && change.field !== 'finalUrl');
}

/* ------------------------------------------------------------------ the defect */

test('a 204 that arrives with markup is not read as the listing', async () => {
  const fetcher = scriptedFetcher([{ status: 204, body: GENERIC }]);
  const { engine } = engineFor(fetcher);
  const [result] = await engine.importUrls(['https://directory.example.test/field-studio'], {
    ownerId: 'demo',
    type: 'partner_directory',
  });

  assert.equal(result.observation.httpStatus, 204);
  assert.equal(result.observation.noContent, true, 'the observation says it carried no representation');
  assert.equal(result.observation.facts.title, null, 'the shell’s title is not the listing’s');
  assert.equal(result.observation.facts.description, null);
  assert.equal(result.observation.facts.name, null);
  assert.equal(result.listing.name, null, 'a URL is not named from markup the status says is not the page');
  assert.equal(result.listing.status, 'target', 'a 204 establishes no identity, so it verifies nothing');

  const content = axis(result.health, 'content');
  assert.equal(content.status, 'blocked', 'the content axis carries no score');
  assert.equal(content.checks.length, 1, 'one row, not six statements about a document that does not exist');
  const readable = row(result.health, 'content.readable');
  assert.equal(readable.ok, null);
  assert.equal(readable.blocked, true);
  assert.match(readable.detail, /^HTTP 204: the response carried no content/);
  assert.deepEqual({ status: readable.evidence.status, noContent: readable.evidence.noContent }, { status: 204, noContent: true });
  assert.equal(row(result.health, 'content.title-present'), undefined, 'no fabricated title verdict');
  assert.equal(row(result.health, 'content.description-length'), undefined);

  const allowed = axis(result.health, 'allowed');
  assert.equal(allowed.status, 'blocked', 'a reachable shell cannot read healthy');
  assert.equal(row(result.health, 'allowed.reachable').ok, true, 'the endpoint did answer');
  assert.match(row(result.health, 'allowed.reachable').detail, /endpoint answered, but with no content/);
  for (const id of ['allowed.required-fields', 'allowed.claims-permitted', 'allowed.copy-length', 'allowed.asset-spec']) {
    assert.equal(row(result.health, id).ok, null, `${id} cannot be read off a no-content response`);
    assert.equal(row(result.health, id).inapplicable, true);
  }
  assert.equal(row(result.health, 'allowed.rules-unmeasured').blocked, true);

  const step = nextStepFor({ listing: result.listing, health: result.health });
  assert.equal(step.stage, 'blocked');
  assert.match(step.action, /answered with no content \(HTTP 204\)/);
  assert.doesNotMatch(step.action, /refused us/, 'nothing refused us');
});

test('an empty 204 and a 205 are the same finding', async () => {
  for (const status of [204, 205]) {
    const { engine } = engineFor(scriptedFetcher([{ status, body: '' }]));
    const [result] = await engine.importUrls(['https://directory.example.test/empty'], { ownerId: 'demo' });
    assert.equal(result.observation.noContent, true, `${status}: marked`);
    assert.equal(axis(result.health, 'content').status, 'blocked', `${status}: content blocked`);
    assert.match(row(result.health, 'content.readable').detail, new RegExp(`^HTTP ${status}:`));
  }
});

test('a real 204 over HTTP is the same finding', async () => {
  const engine = new PresenceEngine({ store: new MemoryStore(), fetcher: new HttpFetcher({ minIntervalMs: 0 }) });
  const [result] = await engine.importUrls([`${SITE.base}/empty`], { ownerId: 'demo' });
  assert.equal(result.observation.httpStatus, 204);
  assert.equal(result.observation.bytes, 0);
  assert.equal(result.observation.noContent, true);
  assert.equal(axis(result.health, 'content').status, 'blocked');
  assert.equal(row(result.health, 'content.title-present'), undefined);
  assert.equal(result.listing.status, 'target');
});

/* ------------------------------------------------------------------ drift */

test('200 -> 204 reports the availability change and no content field changes', async () => {
  const fetcher = scriptedFetcher([
    { status: 200, body: GOOD },
    { status: 204, body: GENERIC },
    { status: 204, body: GENERIC },
  ]);
  const { engine, store } = engineFor(fetcher);
  const [imported] = await engine.importUrls(['https://directory.example.test/field-studio'], { ownerId: 'demo' });
  const [failed] = await engine.check({ ownerId: 'demo', ids: [imported.listing.id] });
  const [again] = await engine.check({ ownerId: 'demo', ids: [imported.listing.id] });

  // The first 204 is an availability change (200 -> 204); a second identical 204 changes nothing at
  // all. Neither reports a content field.
  for (const [label, result, expected] of [
    ['first 204', failed, ['httpStatus']],
    ['second 204', again, []],
  ]) {
    assert.deepEqual(result.drift.changes.map((change) => change.field), expected, `${label}: only the status could move`);
    const liveness = expected.length === 1 ? 1 : 0;
    assert.deepEqual(result.drift.counts, { cosmetic: 0, material: 0, policy: 0, liveness }, `${label}: an availability event, not content drift`);
    assert.deepEqual(contentFieldNames(result.drift.changes), []);
  }

  // The real title was never reported as removed, and the shell's title never as the listing's.
  const observations = await store.listObservations(imported.listing.id, 5);
  const noContent = observations.filter((observation) => observation.httpStatus === 204);
  assert.equal(noContent.length, 2, 'both 204s were stored as attempts');
  for (const observation of noContent) {
    assert.equal(observation.noContent, true);
    assert.equal(observation.facts.title, null, 'the stored observation keeps no shell facts');
  }

  const events = await store.listEvents(imported.listing.id, 20);
  const checked = events.filter((event) => event.type === 'checked');
  assert.equal(checked.length, 2);
  assert.equal(checked[0].data.httpStatus, 204);
  assert.match(String(checked[0].data.noContent), /HTTP 204: the response carried no content/);
  const driftEvents = events.filter((event) => event.type === 'drift');
  for (const event of driftEvents) {
    for (const change of event.data.changes) {
      assert.ok(['httpStatus', 'finalUrl'].includes(change.field), `${change.field} is not a content change`);
    }
  }
});

test('204 -> 200 does not invent added fields either', async () => {
  const fetcher = scriptedFetcher([
    { status: 200, body: GOOD },
    { status: 204, body: GENERIC },
    { status: 200, body: GOOD },
  ]);
  const { engine } = engineFor(fetcher);
  const [imported] = await engine.importUrls(['https://directory.example.test/field-studio'], { ownerId: 'demo' });
  await engine.check({ ownerId: 'demo', ids: [imported.listing.id] });
  const [restored] = await engine.check({ ownerId: 'demo', ids: [imported.listing.id] });

  assert.deepEqual(restored.drift.changes.map((change) => change.field), ['httpStatus']);
  assert.deepEqual(restored.drift.counts, { cosmetic: 0, material: 0, policy: 0, liveness: 1 });
  assert.deepEqual(contentFieldNames(restored.drift.changes), [], 'the page came back; nothing it says changed');
  assert.equal(restored.observation.facts.title, 'Field Studio', 'the restored page is read normally');
});

test('diffFacts: a no-content side compares only availability (pure)', () => {
  const before = { httpStatus: 200, facts: { name: 'Acme', title: 'Acme', description: 'x'.repeat(80), canonical: null, categories: [], claims: [], links: [], images: [], jsonLdTypes: [] }, fetch: { finalUrl: 'https://a.test/' } };
  const shell = { httpStatus: 204, noContent: true, facts: { name: null, title: null, description: null, canonical: null, categories: [], claims: [], links: [], images: [], jsonLdTypes: [] }, fetch: { finalUrl: 'https://a.test/' } };

  assert.deepEqual(diffFacts(before, shell).map((change) => change.field), ['httpStatus']);
  assert.deepEqual(diffFacts(shell, before).map((change) => change.field), ['httpStatus']);
  // Two real pages still compare every field they always did.
  const changed = { ...before, facts: { ...before.facts, title: 'Acme Partners' } };
  assert.deepEqual(diffFacts(before, changed).map((change) => change.field), ['title']);
});

/* ------------------------------------------------------------------ the 200 control */

test('a 200 is byte-identical: healthy content and a real title change is still drift', async () => {
  const engine = new PresenceEngine({ store: new MemoryStore(), fetcher: new HttpFetcher({ minIntervalMs: 0 }) });
  const [imported] = await engine.importUrls([`${SITE.base}/listing`], { ownerId: 'demo' });
  assert.equal(axis(imported.health, 'content').status, 'healthy');
  assert.equal(imported.listing.status, 'verified');
  assert.equal(imported.observation.noContent, undefined);
  assert.equal(row(imported.health, 'content.readable'), undefined, 'a 200 has no reachability row on content');

  const fetcher = scriptedFetcher([
    { status: 200, body: GOOD },
    { status: 200, body: PAGE('Acme Partner Program — new') },
  ]);
  const { engine: driftEngine } = engineFor(fetcher);
  const [first] = await driftEngine.importUrls(['https://directory.example.test/field-studio'], { ownerId: 'demo' });
  const [second] = await driftEngine.check({ ownerId: 'demo', ids: [first.listing.id] });
  assert.equal(second.drift.changes.length > 0, true, 'a real page change is still reported');
  assert.equal(contentFieldNames(second.drift.changes).some((change) => change.field === 'title'), true);
});
