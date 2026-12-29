/**
 * the copy-length rule read the surface's declared range as a single floor.
 *
 * `allowed.copy-length` took `descriptionLengths[0]` and never looked at the second number, while
 * every profile that declares two numbers means a *range* (`profiles.ts`: "An 80-char blurb with a
 * 160-char ceiling is the common directory submission form"; a 40–160 marketplace tagline; an
 * 80–4000 app-store description). Measured on the built CLI against a real http fixture with
 * `--type partner_directory` (which declares `[80, 160]`):
 *
 *   /short  10 chars   → ok: false  "this surface expects at least 80"   allowed degraded 80
 *   /ok    132 chars   → ok: true   "meets the 80-char minimum"          allowed healthy 90
 *   /long 1379 chars   → ok: true   "meets the 80-char minimum"          allowed healthy 90
 *
 * A 1,379-char description is 1,219 characters over the directory's ceiling and graded healthy: it
 * would be refused by (or truncated by) the form the listing is for, and nothing said so. The row
 * now grades the whole range — below the floor, above the ceiling, and (when a surface declares one
 * count) a floor with no ceiling — and a rule that is not a floor/ceiling pair (three counts, a
 * negative, a non-finite) is `ok: null` naming what the surface declared rather than a guess.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeHealth, descriptionBounds, extractFacts, profileFor, rulesFor } from '../dist/index.js';

const BASE = 'https://directory.example.com/partners/acme-sync';
const CLI = new URL('../dist/cli/main.js', import.meta.url).pathname;

/* ------------------------------------------------------------------ fixtures */

function page(description) {
  return `<!doctype html><html lang="en"><head><title>Acme Sync — partner program</title>
  <meta name="description" content="${description.replace(/"/g, '&quot;')}" />
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Acme Sync","description":"${description.replace(/"/g, '\\"')}"}</script>
  <link rel="canonical" href="${BASE}" /></head>
  <body><h1>Acme Sync</h1><p>${description}</p></body></html>`;
}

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

function observation(description) {
  const html = page(description);
  return {
    id: 'obs_1',
    listingId: 'lst_test',
    url: BASE,
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html',
    bytes: html.length,
    contentHash: 'hash',
    facts: extractFacts(html, BASE),
    fetch: { mode: 'third-party', finalUrl: BASE, attempts: 1, redirects: [], durationMs: 5, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

function copyRow(description, type = 'partner_directory', rules) {
  const scores = computeHealth({ listing: listing({ type }), observation: observation(description), rules });
  const allowed = scores.find((s) => s.axis === 'allowed');
  return { row: allowed.checks.find((c) => c.id === 'allowed.copy-length'), axis: allowed };
}

/** A description of exactly `n` characters, as a single sentence. */
function describe(n) {
  const unit = 'Acme Sync keeps your CRM, billing and support tools in step with one API. ';
  return unit.repeat(Math.ceil(n / unit.length)).slice(0, n).trimEnd().padEnd(n, 'x');
}

/* ------------------------------------------------------------------ unit: the bounds */

test('descriptionBounds reads the field as the floor/ceiling range the profiles declare', () => {
  assert.deepEqual(descriptionBounds([80, 160]), { min: 80, max: 160 });
  assert.deepEqual(descriptionBounds([160, 80]), { min: 80, max: 160 }, 'order is not a promise');
  assert.deepEqual(descriptionBounds([500]), { min: 500, max: null }, 'one count is a floor, no ceiling');
  assert.deepEqual(descriptionBounds([80, 80]), { min: 80, max: null }, 'a repeated count is one count — a floor, not a ceiling');
  // Not a floor/ceiling pair: say so instead of grading against the first number.
  assert.equal(descriptionBounds([80, 120, 160]), null);
  assert.equal(descriptionBounds([-1, 160]), null);
  assert.equal(descriptionBounds([Number.NaN, 160]), null);
  assert.equal(descriptionBounds([Number.POSITIVE_INFINITY]), null);
  assert.equal(descriptionBounds([]), null);
});

test('every profile in the vocabulary is a pair this build can read', () => {
  for (const type of ['partner_directory', 'industry_directory', 'marketplace', 'app_store', 'review_site', 'other']) {
    const lengths = profileFor(type).descriptionLengths;
    if (lengths.length === 0) continue;
    assert.ok(descriptionBounds(lengths), `${type} declares ${JSON.stringify(lengths)}, which must be gradable`);
  }
});

/* ------------------------------------------------------------------ health rows */

test('the measured defect: a description over the declared ceiling is no longer healthy', () => {
  const long = describe(1379);
  assert.equal(long.length, 1379);
  const { row, axis } = copyRow(long);
  assert.equal(row.ok, false, '1,379 chars against a 160-char ceiling is not a pass');
  assert.match(row.detail, /over this surface's 160-char ceiling/);
  assert.deepEqual(row.evidence, { length: 1379, target: 80, ceiling: 160, type: 'partner_directory' });
  assert.notEqual(axis.status, 'healthy', 'the axis must show it too, not just the row');
});

test('within the range passes and names the range; below the floor fails and names it', () => {
  const within = copyRow(describe(132));
  assert.equal(within.row.ok, true);
  assert.match(within.row.detail, /is within this surface's 80–160 range/);
  assert.equal(within.axis.status, 'healthy');

  const below = copyRow('Too short.');
  assert.equal(below.row.ok, false);
  assert.match(below.row.detail, /this surface accepts 80–160/);
});

test('the boundaries themselves are inside the range', () => {
  assert.equal(copyRow(describe(80)).row.ok, true, 'exactly the floor is accepted');
  assert.equal(copyRow(describe(160)).row.ok, true, 'exactly the ceiling is accepted');
  assert.equal(copyRow(describe(161)).row.ok, false, 'one character over is over');
  assert.equal(copyRow(describe(79)).row.ok, false, 'one character under is under');
});

test('a surface whose range is not a pair reports `ok: null` with what it declared, never a guess', () => {
  const rules = rulesFor('partner_directory', {
    programUrl: null,
    shape: 'tech',
    requiredFields: ['name'],
    bannedClaimPatterns: [],
    descriptionLengths: [80, 120, 160],
    logoMinPx: null,
  });
  const { row, axis } = copyRow(describe(100), 'partner_directory', rules);
  assert.equal(row.ok, null);
  assert.match(row.detail, /declares 3 description lengths \(80, 120, 160\) — not a minimum\/ceiling pair/);
  assert.deepEqual(row.evidence.declared, [80, 120, 160]);
  // `ok: null` is out of the score, so the axis is graded on what was actually measured.
  assert.ok(axis.checks.every((c) => c.id === 'allowed.copy-length' || c.ok !== null || c.weight >= 0));
});

test('a one-count rule keeps its floor-only meaning and gains no invented ceiling', () => {
  const rules = rulesFor('marketplace', {
    programUrl: null,
    shape: 'tech',
    requiredFields: ['name', 'description'],
    bannedClaimPatterns: [],
    descriptionLengths: [500],
    logoMinPx: null,
  });
  const short = copyRow(describe(100), 'marketplace', rules);
  assert.equal(short.row.ok, false);
  assert.equal(short.row.evidence.target, 500);
  assert.equal(short.row.evidence.ceiling, null);

  const long = copyRow(describe(900), 'marketplace', rules);
  assert.equal(long.row.ok, true, 'a floor with no ceiling accepts any length above it');
  assert.match(long.row.detail, /meets the 500-char minimum/);
});

test('the marketplace tagline still passes at 55 chars where a directory blurb fails', () => {
  const text = 'Acme Sync connects your CRM to the tools around it.';
  assert.equal(copyRow(text, 'marketplace').row.ok, true);
  assert.equal(copyRow(text, 'partner_directory').row.ok, false);
});

/* ------------------------------------------------------------------ end to end */

test('CLI end to end: the same page is healthy on a dir at 132 chars and degraded at 1,379', async () => {
  const bodies = {
    '/ok': page(describe(132)),
    '/long': page(describe(1379)),
  };
  const server = createServer((req, res) => {
    const body = bodies[req.url];
    if (!body) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('nope');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const store = await mkdtemp(join(tmpdir(), 'pk-copylen-'));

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
    for (const [path, expected] of [
      ['/ok', true],
      ['/long', false],
    ]) {
      const result = await run(['import', `${base}${path}`, '--type', 'partner_directory', '--json']);
      assert.equal(result.code, 0, result.err);
      const [entry] = JSON.parse(result.out);
      const allowed = entry.health.find((score) => score.axis === 'allowed');
      const row = allowed.checks.find((c) => c.id === 'allowed.copy-length');
      assert.equal(row.ok, expected, `${path}: ${row.detail}`);
      assert.equal(row.evidence.ceiling, 160, `${path} names the ceiling it measured`);
    }
  } finally {
    server.close();
    await rm(store, { recursive: true, force: true });
  }
});
