/**
 * a non-HTML document was graded by three content checks that described an HTML page it
 * never was.
 *
 * `content.format-supported` was pushed and the function kept going, so a PDF got that row *plus*
 * "no title" and "description 0 chars, below the 40-char readability floor". Measured on the built
 * CLI against a real `application/pdf` responder:
 *
 *   content: unhealthy (14)
 *     content.format-supported  ok=false  non-HTML content type (application/pdf); this build extracts HTML only
 *     content.title-present     ok=false  no title
 *     content.description-length ok=false description 0 chars, below the 40-char readability floor
 *     content.canonical-matches  ok=null  no canonical link on the page
 *     content.no-dead-links      ok=null  link resolution is not enabled …
 *     content.no-stale-years     ok=true  no stale year references
 *
 * An unsupported document yields one actionable content finding about format. The remaining
 * checks require extracted HTML.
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
    // A non-HTML body is not parsed: what the extractor hands back is all there is.
    facts: facts ?? extractFacts(body, BASE),
    fetch: { mode: 'third-party', finalUrl: BASE, attempts: 1, redirects: [], durationMs: 5, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

function contentAxis(options) {
  const scores = computeHealth({ listing: listing(), observation: observation(options) });
  return scores.find((score) => score.axis === 'content');
}

/* ------------------------------------------------------------------ the measured defect */

test('a PDF is graded once: one row saying the format is unsupported, no rows about an HTML page', () => {
  const axis = contentAxis();
  assert.equal(axis.checks.length, 1, `content axis rows: ${axis.checks.map((c) => c.id).join(', ')}`);
  const [row] = axis.checks;
  assert.equal(row.id, 'content.format-supported');
  assert.equal(row.ok, false);
  assert.equal(row.weight, 2);
  assert.match(row.detail, /non-HTML content type \(application\/pdf\); this build extracts HTML only/);
  assert.deepEqual(row.evidence, { contentType: 'application/pdf' });
  assert.equal(axis.status, 'unhealthy', 'an unsupported format is still not a pass');
});

test('the rows the defect produced are gone by name, not by accident', () => {
  const ids = contentAxis().checks.map((check) => check.id);
  for (const id of ['content.title-present', 'content.description-length', 'content.canonical-matches', 'content.no-dead-links', 'content.no-stale-years']) {
    assert.ok(!ids.includes(id), `${id} is a statement about an extracted HTML document, and nothing was extracted`);
  }
});

test('every other non-HTML content type takes the same one-row path', () => {
  for (const contentType of ['application/pdf', 'text/csv', 'application/octet-stream', 'image/png', 'application/vnd.ms-excel']) {
    const axis = contentAxis({ contentType });
    assert.equal(axis.checks.length, 1, `${contentType} produced ${axis.checks.map((c) => c.id).join(', ')}`);
    assert.equal(axis.checks[0].id, 'content.format-supported');
    assert.match(axis.checks[0].detail, new RegExp(contentType.replace(/[.]/g, '\\.')));
  }
});

/* ------------------------------------------------------------------ the contrast, so the short-circuit stays about format */

test('an HTML page with nothing on it still gets every row — emptiness is not an unsupported format', () => {
  const html = '<!doctype html><html><head></head><body></body></html>';
  const axis = contentAxis({ body: html, contentType: 'text/html', facts: extractFacts(html, BASE) });
  const ids = axis.checks.map((check) => check.id);
  for (const id of ['content.title-present', 'content.description-length', 'content.canonical-matches']) {
    assert.ok(ids.includes(id), `an empty HTML page must still be asked these questions (${id})`);
  }
  assert.ok(!ids.includes('content.format-supported'), 'HTML is the supported format');
});

test('an absent content type is treated as HTML, as it was before this change', () => {
  const html = '<!doctype html><html><head><title>Acme</title></head><body><p>hi</p></body></html>';
  const withoutContentType = (() => {
    const obs = observation({ body: html, contentType: 'text/html', facts: extractFacts(html, BASE) });
    delete obs.contentType;
    const scores = computeHealth({ listing: listing(), observation: obs });
    return scores.find((score) => score.axis === 'content');
  })();
  const absent = [contentAxis({ body: html, contentType: null, facts: extractFacts(html, BASE) }), contentAxis({ body: html, contentType: '', facts: extractFacts(html, BASE) }), withoutContentType];
  for (const axis of absent) {
    assert.ok(!axis.checks.some((check) => check.id === 'content.format-supported'), 'a document with no declared type must not be called unsupported');
  }
});

test('XML — including XHTML — is still read as markup', () => {
  const xhtml = '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Acme</title></head><body/></html>';
  for (const contentType of ['application/xhtml+xml', 'text/xml; charset=utf-8']) {
    const axis = contentAxis({ body: xhtml, contentType, facts: extractFacts(xhtml, BASE) });
    assert.ok(!axis.checks.some((check) => check.id === 'content.format-supported'), `${contentType} is markup`);
  }
});

/* ------------------------------------------------------------------ end to end */

test('CLI end to end: importing a PDF says the format is unsupported once, and nothing else on content', async () => {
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
  const store = await mkdtemp(join(tmpdir(), 'pk-nonhtml-'));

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

  try {
    const imported = await run(['import', `${base}/guides/acme-partner-program`, '--type', 'partner_directory', '--json']);
    assert.equal(imported.code, 0, imported.err);
    const [entry] = JSON.parse(imported.out);
    assert.equal(entry.observation.contentType, 'application/pdf');
    const content = entry.health.find((score) => score.axis === 'content');
    assert.deepEqual(
      content.checks.map((check) => [check.id, check.ok]),
      [['content.format-supported', false]],
      `content rows: ${content.checks.map((c) => `${c.id}=${c.ok}`).join(', ')}`,
    );
    assert.match(content.checks[0].detail, /application\/pdf/);

    // The listing is real and openable, and the row reads the same on a re-read from the store.
    const shown = await run(['show', entry.listing.id, '--json']);
    assert.equal(shown.code, 0, shown.err);
    const read = JSON.parse(shown.out);
    const reread = read.health.find((score) => score.axis === 'content');
    assert.equal(reread.checks.length, 1);
    assert.equal(reread.checks[0].id, 'content.format-supported');
  } finally {
    server.close();
    await rm(store, { recursive: true, force: true });
  }
});
