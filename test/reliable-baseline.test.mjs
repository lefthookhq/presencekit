/**
 * a failed read is not a content change.
 *
 * An example of the failure before retaining the last readable baseline:
 *
 *   observation-proof.mjs  403 failure blocked/blocked none
 *                          403 restored healthy/healthy httpStatus,name,title,description,claims
 *   upgrade-proof.mjs      (legacy 204 written before the noContent flag existed, then a 200)
 *                          200 [ 'httpStatus', 'name', 'title', 'description', 'claims' ]
 *
 * A refusal blocks both axes correctly, but the next check compared the restored page with the refused
 * observation (empty facts, or an error shell) and reported the real page's name, title, description and
 * claims as changed — an outage presented as an edit. `servesContent` now answers whether an observation
 * read a document at all (2xx, not 204/205, not marked `noContent`), and every drift report — `check`,
 * `diff` and `list` — takes its **content** baseline from the newest observation that did, while
 * liveness still comes from the immediate predecessor. A page that was not read changes nothing but
 * availability; only the actual correction is content drift.
 *
 * Reliability is derived from the status on read, so an observation written by an older build (a 204
 * with facts and no `noContent` flag) is never trusted as a baseline. Stored evidence is never rewritten.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HttpFetcher, MemoryStore, PresenceEngine, diffFacts, servesContent } from '../dist/index.js';

/* ------------------------------------------------------------------ fixtures */

const ORIGINAL_DESCRIPTION =
  'Field Studio builds useful accounting integrations for boutique consulting teams.';
const CORRECTED_DESCRIPTION =
  'Field Studio builds accounting integrations and a partner program for boutique consultancies.';
const SHELL =
  '<title>Partner Directory</title><h1>The Customer Platform</h1>' +
  '<meta name="description" content="Discover thousands of products from the global directory of business tools.">' +
  '<p>Profile not found. Back to Marketplace.</p>';

const page = (title, description) =>
  `<!doctype html><html><head><title>${title}</title>` +
  `<meta name="description" content="${description}">` +
  `</head><body><h1>${title}</h1></body></html>`;

const PAGES = {
  original: page('Field Studio', ORIGINAL_DESCRIPTION),
  corrected: page('Field Studio Accounting', CORRECTED_DESCRIPTION),
};

let SITE;

/** `mode` decides what the origin answers: a real page, a refusal, or the corrected page. */
async function startSite() {
  const state = { mode: 'original' };
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nAllow: /\n');
    }
    if (path !== '/listing') {
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('<title>Not Found</title>');
    }
    if (state.mode === 'refuse') {
      // A refusal that carries markup, exactly like the marketplace measured in the probe.
      res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(SHELL);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(PAGES[state.mode] ?? PAGES.original);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  SITE = {
    state,
    base: `http://127.0.0.1:${server.address().port}`,
    server,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test.before(startSite);
test.after(async () => {
  await SITE.close();
});

function newEngine(store = new MemoryStore()) {
  return new PresenceEngine({ store, fetcher: new HttpFetcher() });
}

const fields = (report) => (report?.changes ?? []).map((change) => change.field).sort();
const fieldNames = (changes) => (changes ?? []).map((change) => change.field).sort();
const axis = (health, name) => health.find((score) => score.axis === name);
const row = (health, id) => health.find((score) => score.axis === 'content')?.checks.find((check) => check.id === id);

function scriptedFetcher(steps) {
  let call = 0;
  return {
    calls: () => call,
    async fetch({ url }) {
      const step = steps[Math.min(call, steps.length - 1)];
      call += 1;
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

/* ------------------------------------------------------- the pure question */

test('servesContent: only a 2xx that carried a document can be a content baseline', () => {
  assert.equal(servesContent({ httpStatus: 200 }), true);
  assert.equal(servesContent({ httpStatus: 203 }), true);
  assert.equal(servesContent({ httpStatus: 204 }), false);
  assert.equal(servesContent({ httpStatus: 205 }), false);
  assert.equal(servesContent({ httpStatus: 304 }), false);
  assert.equal(servesContent({ httpStatus: 403 }), false);
  assert.equal(servesContent({ httpStatus: 404 }), false);
  assert.equal(servesContent({ httpStatus: 500 }), false);
  assert.equal(servesContent(null), false);
  assert.equal(servesContent(undefined), false);
  // The flag can only ever make an observation less reliable, never more.
  assert.equal(servesContent({ httpStatus: 200, noContent: true }), false);
  assert.equal(servesContent({ httpStatus: 403, noContent: false }), false);
});

test('diffFacts compares content with the baseline it is given, not with a refused predecessor', () => {
  const facts = (name, description) => ({
    name,
    title: name,
    description,
    canonical: null,
    categories: [],
    claims: [],
    links: [],
    images: [],
    jsonLdTypes: [],
    addresses: [],
    programUrl: null,
  });
  const baseline = { httpStatus: 200, facts: facts('Field Studio', ORIGINAL_DESCRIPTION) };
  const refused = { httpStatus: 403, facts: facts('Partner Directory', 'Discover thousands of products.') };
  const corrected = { httpStatus: 200, facts: facts('Field Studio', CORRECTED_DESCRIPTION) };
  const identical = { httpStatus: 200, facts: facts('Field Studio', ORIGINAL_DESCRIPTION) };

  // Refused predecessor, real baseline: only the availability event.
  assert.deepEqual(fieldNames(diffFacts(refused, identical, { contentBaseline: baseline })), ['httpStatus']);
  // Without an explicit baseline a refused predecessor cannot be one — still only availability.
  assert.deepEqual(fieldNames(diffFacts(refused, identical)), ['httpStatus']);
  // A real correction against the baseline shows as content drift, before-values from the baseline.
  const changes = diffFacts(refused, corrected, { contentBaseline: baseline });
  assert.deepEqual(changes.map((change) => change.field).sort(), ['description', 'httpStatus']);
  assert.equal(changes.find((change) => change.field === 'description').before, ORIGINAL_DESCRIPTION);
});

/* ------------------------------------- the measured sequence, over real HTTP */

test('200 → 403 → identical 200: the recovery is availability, not an edit', async () => {
  const store = new MemoryStore();
  const engine = newEngine(store);
  await engine.init();
  const url = `${SITE.base}/listing`;

  const [imported] = await engine.importUrls([url], { ownerId: 'demo' });
  const id = imported.listing.id;
  const first = imported.observation;
  assert.equal(first.httpStatus, 200);

  SITE.state.mode = 'refuse';
  const [refused] = await engine.check({ ids: [id] });
  assert.equal(refused.observation.httpStatus, 403);
  assert.equal(refused.drift, null, 'a refused check has nothing to compare, so no report');
  assert.equal(axis(refused.health, 'content').status, 'blocked');
  assert.equal(axis(refused.health, 'allowed').status, 'blocked');

  SITE.state.mode = 'original';
  const [restored] = await engine.check({ ids: [id] });
  assert.equal(restored.observation.httpStatus, 200);
  assert.deepEqual(fields(restored.drift), ['httpStatus'], 'the restored page is not a set of changes');
  assert.equal(restored.drift.fromObservationId, refused.observation.id, 'liveness follows the immediate predecessor');
  assert.equal(restored.drift.contentFrom.observationId, first.id, 'content follows the last readable check');
  assert.equal(restored.drift.contentFrom.httpStatus, 200);
  assert.equal(restored.drift.contentSkipped, null);

  // The persisted doors tell the same story — one report, three readers.
  assert.deepEqual(fields(await engine.diff(id)), ['httpStatus']);
  const [summary] = await engine.list({ ownerId: 'demo' });
  assert.deepEqual(fields(summary.drift), ['httpStatus']);
  assert.equal(summary.drift.contentFrom.observationId, first.id);

  // The informational row does not contradict the report it points at.
  const stable = row(restored.health, 'content.page-stable');
  assert.equal(stable.evidence.changed, false);
  assert.equal(stable.detail, 'page unchanged since the last readable check');
  assert.equal(stable.evidence.comparedWith, first.id);

  // Attempts, timestamps and access events are preserved, not folded away.
  const observations = await store.listObservations(id);
  assert.deepEqual(
    observations.map((observation) => observation.httpStatus),
    [200, 403, 200],
  );
  for (const observation of observations) assert.equal(observation.fetch.attempts, 1);
  const attempts = (await store.listEvents(id)).filter((event) => ['imported', 'checked'].includes(event.type));
  assert.deepEqual(
    attempts.map((event) => event.data.httpStatus),
    [200, 403, 200],
    'the refused attempt is still an event',
  );
});

test('200 → 403 → corrected 200: only the correction is content drift, measured from the last readable check', async () => {
  const store = new MemoryStore();
  const engine = newEngine(store);
  await engine.init();
  const url = `${SITE.base}/listing`;
  const [imported] = await engine.importUrls([url], { ownerId: 'demo' });
  const id = imported.listing.id;

  SITE.state.mode = 'refuse';
  await engine.check({ ids: [id] });
  SITE.state.mode = 'corrected';
  const [corrected] = await engine.check({ ids: [id] });

  const changes = corrected.drift.changes;
  assert.deepEqual(fields(corrected.drift), ['claims', 'description', 'httpStatus', 'name', 'title']);
  const description = changes.find((change) => change.field === 'description');
  assert.equal(description.before, ORIGINAL_DESCRIPTION, 'before is the last readable page, not the refusal shell');
  assert.equal(description.after, CORRECTED_DESCRIPTION);
  assert.equal(changes.find((change) => change.field === 'name').before, 'Field Studio');
  assert.ok(
    !changes.some((change) => change.before && change.before.includes('Discover thousands of products')),
    'nothing from the refused error shell appears as a before-value',
  );
  assert.equal(corrected.drift.contentFrom.observationId, imported.observation.id);

  // diff and list agree, and the informational row says "changed since the last readable check".
  assert.deepEqual(fields(await engine.diff(id)), ['claims', 'description', 'httpStatus', 'name', 'title']);
  const [summary] = await engine.list({ ownerId: 'demo' });
  assert.deepEqual(fields(summary.drift), ['claims', 'description', 'httpStatus', 'name', 'title']);
  const stable = row(corrected.health, 'content.page-stable');
  assert.equal(stable.evidence.changed, true);
  assert.equal(stable.detail, 'page content changed since the last readable check (informational; see drift)');
});

test('no readable predecessor: the first 200 after a refusal is the baseline, not a page of additions', async () => {
  const store = new MemoryStore();
  const engine = newEngine(store);
  await engine.init();
  const url = `${SITE.base}/listing`;

  SITE.state.mode = 'refuse';
  const [imported] = await engine.importUrls([url], { ownerId: 'demo' });
  const id = imported.listing.id;
  assert.equal(imported.observation.httpStatus, 403);

  SITE.state.mode = 'original';
  const [first] = await engine.check({ ids: [id] });
  // The refusal is the immediate predecessor, but it read nothing: compare availability, and say plainly
  // that no content baseline exists — do not report the whole page as "added".
  assert.deepEqual(fields(first.drift), ['httpStatus']);
  assert.equal(first.drift.contentFrom, null);
  assert.equal(first.drift.contentSkipped, 'no earlier readable observation: this check is the content baseline');
  assert.deepEqual(fields(await engine.diff(id)), ['httpStatus']);
  const stable = row(first.health, 'content.page-stable');
  assert.equal(stable.evidence.changed, null);
  assert.match(stable.detail, /no earlier readable check/);
});

/* ------------------------------------------- the store-upgrade case (legacy 204) */

test('a legacy 204 written before the noContent flag existed is not a content baseline', async () => {
  // The upgrade probe: an older build stored a 204 whose facts came from the generic shell, with no
  // `noContent` marker. Reliability must come from the status, not from the optional flag.
  const store = new MemoryStore();
  const fetcher = scriptedFetcher([
    { status: 200, body: PAGES.original },
    { status: 200, body: PAGES.original },
  ]);
  const engine = new PresenceEngine({ store, fetcher });
  await engine.init();
  const url = 'https://directory.example.test/field-studio';
  const [imported] = await engine.importUrls([url], { ownerId: 'demo' });
  const id = imported.listing.id;

  const legacy = structuredClone(imported.observation);
  legacy.id = 'obs_legacy_204';
  legacy.httpStatus = 204;
  legacy.fetchedAt = new Date(1700000900000).toISOString();
  legacy.facts = { ...legacy.facts, name: 'Partner Directory', title: 'Partner Directory', description: 'Discover thousands of products.' };
  legacy.contentHash = 'legacy-shell-hash';
  delete legacy.noContent; // an older build never wrote it
  await store.appendObservation(legacy);

  const [restored] = await engine.check({ ids: [id] });
  assert.equal(restored.observation.httpStatus, 200);
  assert.deepEqual(fields(restored.drift), ['httpStatus'], 'a 204 row cannot make the real page look changed');
  assert.equal(restored.drift.contentFrom.observationId, imported.observation.id);

  assert.deepEqual(fields(await engine.diff(id)), ['httpStatus']);
  const [summary] = await engine.list({ ownerId: 'demo' });
  assert.deepEqual(fields(summary.drift), ['httpStatus']);

  // Stored evidence is immutable: the legacy row still says what it said.
  const held = await store.listObservations(id);
  assert.equal(held.find((observation) => observation.id === 'obs_legacy_204').facts.name, 'Partner Directory');
});

/* ------------------------------------------------- 204/205 integration checks */

test('200 → 204 → 200 reports the status and never a content field', async () => {
  const store = new MemoryStore();
  const fetcher = scriptedFetcher([
    { status: 200, body: PAGES.original },
    { status: 204, body: SHELL },
    { status: 200, body: PAGES.original },
  ]);
  const engine = new PresenceEngine({ store, fetcher });
  await engine.init();
  const url = 'https://directory.example.test/field-studio';
  const [imported] = await engine.importUrls([url], { ownerId: 'demo' });
  const id = imported.listing.id;

  const [noContent] = await engine.check({ ids: [id] });
  assert.equal(noContent.observation.noContent, true);
  assert.deepEqual(fields(noContent.drift), ['httpStatus']);
  assert.equal(
    noContent.drift.contentSkipped,
    'this check read no document (HTTP 204), so no content field was compared',
  );

  const [restored] = await engine.check({ ids: [id] });
  assert.deepEqual(fields(restored.drift), ['httpStatus']);
  assert.equal(restored.drift.contentFrom.observationId, imported.observation.id);
  assert.deepEqual(fields(await engine.diff(id)), ['httpStatus']);
});
