/**
 * the `allowed` axis graded a document this build cannot parse by rules it cannot apply.
 *
 * The content checks treat an unsupported body as a single format finding. The
 * `allowed` axis asked four more questions of the same never-parsed document. Measured on the built
 * CLI against a real `application/pdf` responder, `--type partner_directory` (before this change):
 *
 *   allowed: unhealthy (50)
 *     allowed.reachable         ok=true   HTTP 200
 *     allowed.required-fields   ok=false  missing required fields: name, description
 *     allowed.claims-permitted  ok=null   no program rules declared; prohibited-claim list unknown
 *     allowed.copy-length       ok=false  description 0 chars, this surface accepts 80–160
 *     allowed.asset-spec        ok=false  no image asset found (logo/OG image missing); this surface asks for a 512px logo minimum
 *     allowed.claim-state       ok=true   claim state claimable
 *     allowed.status-settled    ok=true   listing status verified
 *
 * Three failures for a document nothing extracted. A *blocking* row is not a failure and not a
 * pass, so each fact-shaped row is now `ok: null` naming the content type, the rows that really
 * were measured (reachability, the listing's own record) keep their verdicts, and one `blocked`
 * row states that the submission rules were not graded — so the axis carries no score instead of
 * reporting a reachable PDF as allowed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeHealth, extractFacts } from '../dist/index.js';

const BASE = 'https://docs.example.com/guides/acme-partner-program';
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;
const PDF = '%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n';
const FACT_SHAPED = ['allowed.required-fields', 'allowed.claims-permitted', 'allowed.copy-length', 'allowed.asset-spec'];

function listing(overrides = {}) {
  return {
    id: 'lst_test',
    url: BASE,
    type: 'partner_directory',
    name: 'Acme Sync',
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

function observation({ body = PDF, contentType = 'application/pdf', facts = null } = {}) {
  return {
    id: 'obs_1',
    listingId: 'lst_test',
    url: BASE,
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: 200,
    contentType,
    bytes: body.length,
    contentHash: 'hash',
    facts: facts ?? extractFacts(body, BASE),
    fetch: { mode: 'third-party', finalUrl: BASE, attempts: 1, redirects: [], durationMs: 5, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

function allowedAxis({ body, contentType, facts, listingOverrides = {}, rules = null } = {}) {
  const scores = computeHealth({
    listing: listing(listingOverrides),
    observation: observation({ body, contentType, facts }),
    rules,
  });
  return scores.find((score) => score.axis === 'allowed');
}

/* ------------------------------------------------------------------ the measured defect */

test('a PDF is graded on what was measured: three rule rows are null naming the format, not failures', () => {
  const axis = allowedAxis();
  const byId = Object.fromEntries(axis.checks.map((row) => [row.id, row]));

  for (const id of ['allowed.required-fields', 'allowed.copy-length', 'allowed.asset-spec']) {
    assert.ok(byId[id], `${id} must still be reported`);
    assert.equal(byId[id].ok, null, `${id} is a statement about a document this build never parsed`);
    assert.match(byId[id].detail, /non-HTML content type \(application\/pdf\); this build extracts HTML only/);
    assert.equal(byId[id].evidence.contentType, 'application/pdf');
  }
  // The detail names the rule it could not apply, so the reader knows what was skipped.
  assert.match(byId['allowed.required-fields'].detail, /required fields \(name, description\)/);
  assert.deepEqual(byId['allowed.required-fields'].evidence, { required: ['name', 'description'], contentType: 'application/pdf' });
  assert.deepEqual(byId['allowed.copy-length'].evidence, { contentType: 'application/pdf', declared: [80, 160], type: 'partner_directory' });
  assert.deepEqual(byId['allowed.asset-spec'].evidence, { contentType: 'application/pdf', logoMinPx: 512, measured: false });
  // Nothing is invented about which fields were missing.
  assert.ok(!('missing' in byId['allowed.required-fields'].evidence));
});

test('the axis keeps what it measured, drops the verdict it never had, and says why', () => {
  const axis = allowedAxis();
  const byId = Object.fromEntries(axis.checks.map((row) => [row.id, row]));

  // Measured: the surface is reachable and the listing's own record is in order.
  assert.equal(byId['allowed.reachable'].ok, true);
  assert.equal(byId['allowed.reachable'].detail, 'HTTP 200');
  assert.equal(byId['allowed.claim-state'].ok, true);
  assert.equal(byId['allowed.status-settled'].ok, true);

  // Not measured: the submission rules. One row, blocked, so the axis cannot read as a pass.
  assert.equal(byId['allowed.rules-unmeasured'].ok, null);
  assert.equal(byId['allowed.rules-unmeasured'].blocked, true);
  assert.match(byId['allowed.rules-unmeasured'].detail, /submission rules were not graded: non-HTML content type \(application\/pdf\)/);
  assert.equal(axis.status, 'blocked', 'a reachable PDF is not an allowed surface — we never graded its rules');
  assert.equal(axis.score, null, 'a blocked axis carries no score');
});

test('the branch keys on the format, not on emptiness: facts that *were* extracted cannot turn the rows into a verdict', () => {
  // A body a naive extractor will happily parse — a title and a long description — served as
  // text/plain. Before this change those facts made required-fields and copy-length pass on a
  // document whose real content this build cannot interpret.
  const description = 'Acme Sync is a partner program for teams that ship integrations. '.repeat(2).trim();
  const body = `<!doctype html><html><head><title>Acme Sync</title><meta name="description" content="${description}"></head><body><h1>Acme Sync</h1></body></html>`;
  const facts = extractFacts(body, BASE);
  assert.ok(facts.title, 'the fixture must produce a title, or this test proves nothing');
  assert.ok((facts.description ?? '').length >= 80 && (facts.description ?? '').length <= 160, 'the fixture must produce a description inside the surface range');

  const axis = allowedAxis({ body, contentType: 'text/plain', facts });
  const byId = Object.fromEntries(axis.checks.map((row) => [row.id, row]));

  for (const id of FACT_SHAPED) {
    assert.equal(byId[id].ok, null, `${id} must stay null even though the extractor found text`);
    assert.match(byId[id].detail, /text\/plain/);
  }
  assert.equal(axis.status, 'blocked');

  // The control: the same body served as HTML is graded by those rules, and the facts pass them.
  const asHtml = allowedAxis({ body, contentType: 'text/html', facts: extractFacts(body, BASE) });
  const htmlById = Object.fromEntries(asHtml.checks.map((row) => [row.id, row]));
  assert.equal(htmlById['allowed.required-fields'].ok, true);
  assert.equal(htmlById['allowed.copy-length'].ok, true);
  assert.ok(!htmlById['allowed.rules-unmeasured']);
});

test('a declared prohibited-claim rule is not answered "no prohibited claims found" on a PDF', () => {
  const rules = {
    programUrl: null,
    shape: 'tech',
    requiredFields: ['name'],
    bannedClaimPatterns: ['#1 ', 'best-in-class'],
    descriptionLengths: [80, 160],
    logoMinPx: 512,
  };
  const pdf = allowedAxis({ rules });
  const claims = pdf.checks.find((row) => row.id === 'allowed.claims-permitted');
  assert.equal(claims.ok, null, 'the rule was declared and never applied');
  assert.match(claims.detail, /prohibited claims could not be checked: non-HTML content type \(application\/pdf\)/);
  assert.deepEqual(claims.evidence, { contentType: 'application/pdf', declared: 2 });

  // Control: the same rule on an HTML page is applied (and here passes), which is what makes the
  // PDF's `ok: null` a refusal to answer rather than a disabled check.
  const html = '<!doctype html><html><head><title>Acme</title><meta name="description" content="Acme Sync connects your stack to ours with a single API."></head><body/></html>';
  const page = allowedAxis({ body: html, contentType: 'text/html', facts: extractFacts(html, BASE), rules });
  const htmlClaims = page.checks.find((row) => row.id === 'allowed.claims-permitted');
  assert.equal(htmlClaims.ok, true);
  assert.equal(htmlClaims.detail, 'no prohibited claims found');
});

test('every non-HTML content type takes the same path, and each row names its own type', () => {
  for (const contentType of ['application/pdf', 'text/csv', 'application/octet-stream', 'image/png', 'application/vnd.ms-excel']) {
    const axis = allowedAxis({ contentType });
    const byId = Object.fromEntries(axis.checks.map((row) => [row.id, row]));
    for (const id of FACT_SHAPED) {
      assert.equal(byId[id].ok, null, `${contentType}: ${id}`);
      assert.ok(byId[id].detail.includes(contentType), `${contentType}: ${byId[id].detail}`);
    }
    assert.equal(axis.status, 'blocked', contentType);
  }
});

test('the profile still speaks: a surface with no copy rule or logo minimum, and one that asks for 1024px', () => {
  const review = allowedAxis({ listingOverrides: { type: 'review_site' } });
  const reviewCopy = review.checks.find((row) => row.id === 'allowed.copy-length');
  assert.equal(reviewCopy.ok, null);
  assert.match(reviewCopy.detail, /non-HTML content type \(application\/pdf\)/);
  assert.deepEqual(reviewCopy.evidence.declared, []);

  const app = allowedAxis({ listingOverrides: { type: 'app_store' } });
  const asset = app.checks.find((row) => row.id === 'allowed.asset-spec');
  assert.equal(asset.evidence.logoMinPx, 1024);
  assert.equal(asset.evidence.measured, false);
});

/* ------------------------------------------------------------------ the contrast: HTML is unchanged */

test('an empty HTML page still has every rule graded — emptiness is not an unsupported format', () => {
  const html = '<!doctype html><html><head></head><body></body></html>';
  const axis = allowedAxis({ body: html, contentType: 'text/html', facts: extractFacts(html, BASE) });
  const byId = Object.fromEntries(axis.checks.map((row) => [row.id, row]));

  assert.equal(byId['allowed.required-fields'].ok, false);
  assert.equal(byId['allowed.required-fields'].detail, 'missing required fields: name, description');
  assert.equal(byId['allowed.copy-length'].ok, false);
  assert.equal(byId['allowed.asset-spec'].ok, false);
  assert.ok(!byId['allowed.rules-unmeasured'], 'an HTML page was graded, so there is nothing blocked');
  assert.notEqual(axis.status, 'blocked');
});

test('an absent content type and XML/XHTML are HTML-like, as before', () => {
  const html = '<!doctype html><html><head><title>Acme</title><meta name="description" content="Acme Sync connects your stack to ours with a single API, cheaply."></head><body><h1>Acme Sync</h1></body></html>';
  const facts = extractFacts(html, BASE);
  const absent = observation({ body: html, contentType: 'text/html', facts });
  delete absent.contentType;
  const withoutType = computeHealth({ listing: listing(), observation: absent }).find((score) => score.axis === 'allowed');
  const blank = allowedAxis({ body: html, contentType: '', facts });
  const xhtml = '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Acme</title><meta name="description" content="Acme Sync connects your stack to ours with a single API, cheaply."/></head><body><h1>Acme Sync</h1></body></html>';
  const xml = allowedAxis({ body: xhtml, contentType: 'application/xhtml+xml', facts: extractFacts(xhtml, BASE) });
  const textXml = allowedAxis({ body: xhtml, contentType: 'text/xml; charset=utf-8', facts: extractFacts(xhtml, BASE) });

  for (const axis of [withoutType, blank, xml, textXml]) {
    const byId = Object.fromEntries(axis.checks.map((row) => [row.id, row]));
    assert.equal(byId['allowed.required-fields'].ok, true);
    assert.ok(!byId['allowed.rules-unmeasured']);
    assert.notEqual(axis.status, 'blocked');
  }
});

/* ------------------------------------------------------------------ end to end */

test('CLI end to end: importing a PDF reports allowed as blocked over the rules it never graded', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/pdf' });
    res.end(PDF);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const store = await mkdtemp(join(tmpdir(), 'pk-nonhtml-allowed-'));

  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        env: { ...process.env, PRESENCEKIT_STORE: `fs:${store}` },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (err += chunk));
      child.on('close', (code) => resolve({ code, out, err }));
    });

  const allowedShape = (health) => {
    const allowed = health.find((score) => score.axis === 'allowed');
    return {
      status: allowed.status,
      score: allowed.score,
      rows: allowed.checks.map((row) => [row.id, row.ok]),
    };
  };

  try {
    const imported = await run(['import', `${base}/guides/acme-partner-program`, '--type', 'partner_directory', '--json']);
    assert.equal(imported.code, 0, imported.err);
    const [entry] = JSON.parse(imported.out);

    const shape = allowedShape(entry.health);
    assert.equal(shape.status, 'blocked');
    assert.equal(shape.score, null);
    assert.deepEqual(shape.rows, [
      ['allowed.reachable', true],
      ['allowed.required-fields', null],
      ['allowed.claims-permitted', null],
      ['allowed.copy-length', null],
      ['allowed.asset-spec', null],
      ['allowed.claim-state', true],
      ['allowed.status-settled', true],
      ['allowed.rules-unmeasured', null],
    ]);
    // The content axis keeps its format finding.
    const content = entry.health.find((score) => score.axis === 'content');
    assert.deepEqual(content.checks.map((row) => [row.id, row.ok]), [['content.format-supported', false]]);

    // A re-read from the store says the same thing.
    const shown = await run(['show', entry.listing.id, '--json']);
    assert.equal(shown.code, 0, shown.err);
    assert.deepEqual(allowedShape(JSON.parse(shown.out).health), shape);
  } finally {
    server.close();
    await rm(store, { recursive: true, force: true });
  }
});
