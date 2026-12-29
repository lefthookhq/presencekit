import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryStore,
  PresenceEngine,
  computeHealth,
  descriptionFor,
  effectiveCanonical,
  extractFacts,
  validateProfile,
} from '../dist/index.js';

const LISTING_URL = 'https://connector.example/apps/acme-sync/integrations';

const PROFILE = {
  ownerId: 'owner-1',
  identity: {
    name: 'Acme Sync',
    tagline: 'Know what the web says about you, and when it changes.',
    positioning: 'The rest of your marketing site, on domains you do not own.',
    descriptions: {
      '60': 'Acme Sync keeps your CRM and billing in step with one API.',
      '140': 'Acme Sync keeps your CRM, billing and support tools in step with one API, so revenue teams stop re-keying data by hand.',
      '300': 'Acme Sync keeps your CRM, billing and support tools in step with one API, so revenue teams stop re-keying the same data by hand across every system they already run, and finance finally trusts the pipeline it reports on every week of the quarter.',
    },
    oneLiner: 'One API in step with the tools you already run.',
    categories: ['Data Integration', 'Revenue Operations'],
    claims: [
      { id: 'soc2', text: 'SOC 2 Type II', evidence: 'audit report 2026' },
      { id: 'speed', text: 'live in under an hour', evidence: 'onboarding median, 2026' },
      { id: 'enterprise', text: 'used by enterprises', evidence: 'customer list' },
    ],
    canonicalUrls: ['https://acme.example'],
    assets: [{ label: 'logo-square', url: 'https://acme.example/logo-512.png', width: 512, height: 512 }],
    links: { docs: 'https://acme.example/docs' },
  },
  places: {
    connector: {
      name: 'Connector app directory',
      type: 'marketplace',
      descriptionLength: 140,
      requiredFields: ['name', 'description', 'images'],
      categories: ['CRM', 'Productivity'],
      logoMinPx: 256,
      prohibitedClaims: ['speed'],
      listingUrls: [LISTING_URL],
    },
    partner: {
      name: 'Partner directory',
      type: 'partner_directory',
      descriptionLength: 300,
      requiredFields: ['name', 'description', 'canonical'],
    },
  },
};

function listing(overrides = {}) {
  return {
    id: 'lst_test',
    url: LISTING_URL,
    type: 'marketplace',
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

function observation(html, url = LISTING_URL) {
  return {
    id: 'obs_1',
    listingId: 'lst_test',
    url,
    fetchedAt: '2026-12-08T00:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html',
    bytes: html.length,
    contentHash: 'h1',
    facts: extractFacts(html, url),
    fetch: { mode: 'third-party', finalUrl: url, attempts: 1, redirects: [], durationMs: 3, userAgent: 't', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
  };
}

test('canonical: a place is found by its mapped URL, then by type, then inherited', () => {
  const byUrl = effectiveCanonical(PROFILE, listing());
  assert.equal(byUrl.placeName, 'Connector app directory');
  assert.equal(byUrl.description.target, 140);

  const byType = effectiveCanonical(PROFILE, listing({ url: 'https://other.example/marketplace/acme' }));
  assert.equal(byType.placeName, 'Connector app directory', 'type mapping still finds the place');

  const nobody = effectiveCanonical(PROFILE, listing({ url: 'https://nowhere.example/x', type: 'other' }));
  assert.equal(nobody.placeName, null, 'no place means identity defaults, not a guess');
  assert.deepEqual(nobody.requiredFields, ['name', 'description']);
});

test('canonical: description resolution picks the longest block at or under the target', () => {
  const identity = PROFILE.identity;
  assert.equal(descriptionFor(identity, 140)?.target, 140);
  assert.equal(descriptionFor(identity, 150)?.target, 140);
  assert.equal(descriptionFor(identity, 50)?.target, 60, 'nothing under the target falls back to the shortest');
  assert.equal(descriptionFor(identity, null)?.target, 60);
});

test('canonical: a place can prohibit a claim, and the effective set drops it', () => {
  const effective = effectiveCanonical(PROFILE, listing());
  assert.deepEqual(effective.claims.map((claim) => claim.id), ['soc2', 'enterprise']);
  assert.deepEqual(effective.prohibitedClaims, ['speed']);
});

test('canonical: the place decides the taxonomy and the logo floor', () => {
  const effective = effectiveCanonical(PROFILE, listing());
  assert.deepEqual(effective.categories, ['CRM', 'Productivity'], 'the surface taxonomy wins over ours');
  assert.equal(effective.logoMinPx, 256);
});

test('canonical: validation catches the typo that would silently change every grade', () => {
  const broken = {
    ...PROFILE,
    identity: {
      ...PROFILE.identity,
      descriptions: { '60': 'x'.repeat(30) },
      claims: [{ id: 'a', text: 'a claim', evidence: '' }],
    },
    places: { bad: { name: 'Bad place', prohibitedClaims: ['nope'], descriptionLength: 9000 } },
  };
  const problems = validateProfile(broken);
  assert.ok(problems.some((p) => /against a 60-char target/.test(p)), problems.join(' | '));
  assert.ok(problems.some((p) => /unknown claim/.test(p)), problems.join(' | '));
  assert.ok(problems.some((p) => /longest block is 60/.test(p)), problems.join(' | '));
  assert.ok(problems.some((p) => /no evidence/.test(p)), problems.join(' | '));
  assert.deepEqual(validateProfile(PROFILE), []);
});

test('canonical: the canonical decides the axes — required fields, copy target, claims', () => {
  const html = `<html><head><title>Acme Sync · Connector</title>
<meta name="description" content="Acme Sync keeps your CRM, billing and support tools in step with one API, so revenue teams stop re-keying data by hand.">
<link rel="canonical" href="${LISTING_URL}"></head>
<body><h1>Acme Sync</h1><p>Acme Sync is live in under an hour and SOC 2 Type II compliant.</p>
<img src="/logo.png"></body></html>`;
  const scores = computeHealth({
    listing: listing(),
    observation: observation(html),
    canonical: effectiveCanonical(PROFILE, listing()),
  });
  const allowed = scores.find((s) => s.axis === 'allowed');
  const content = scores.find((s) => s.axis === 'content');

  // the place requires images; the page has one, so that check passes
  assert.equal(allowed.checks.find((c) => c.id === 'allowed.required-fields').ok, true);
  // the copy target is the place's 140, not the type profile's default
  assert.equal(allowed.checks.find((c) => c.id === 'allowed.copy-length').ok, true);
  // "live in under an hour" is not in the canonical profile
  const claims = allowed.checks.find((c) => c.id === 'allowed.claims-canonical');
  assert.equal(claims.ok, false, 'an unapproved claim is caught');
  assert.match(claims.detail, /not in the canonical profile/);
  // and the approved copy is the canonical block, so identical text passes
  assert.equal(content.checks.find((c) => c.id === 'content.approved-copy').ok, true);
});

test('canonical: drift from the canonical block fails the copy check with a similarity', () => {
  const html = `<html><head><title>Acme Sync · Connector</title>
<meta name="description" content="Acme Sync is a completely different product that does something else entirely for other people.">
<link rel="canonical" href="${LISTING_URL}"></head><body><img src="/logo.png"></body></html>`;
  const scores = computeHealth({
    listing: listing(),
    observation: observation(html),
    canonical: effectiveCanonical(PROFILE, listing()),
  });
  const copy = scores.find((s) => s.axis === 'content').checks.find((c) => c.id === 'content.approved-copy');
  assert.equal(copy.ok, false);
  assert.ok(copy.evidence.similarity < 0.5, JSON.stringify(copy.evidence));
});

test('canonical: the engine consults the provider per owner, through a port', async () => {
  const calls = [];
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: {
      async fetch(request) {
        return {
          url: request.url,
          finalUrl: request.url,
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><head><title>Acme Sync</title><meta name="description" content="Acme Sync keeps your CRM, billing and support tools in step with one API."><link rel="canonical" href="https://connector.example/apps/acme-sync/integrations"></head><body><img src="/logo.png"></body></html>',
          bytes: 200,
          fetchedAt: '2026-12-08T00:00:00.000Z',
          durationMs: 1,
          redirects: [],
          attempts: 1,
        };
      },
    },
    canonicalProfile: {
      name: 'test-canonical',
      async forOwner(ownerId) {
        calls.push(ownerId);
        return PROFILE;
      },
    },
    now: () => new Date('2026-12-08T12:00:00.000Z'),
  });
  await engine.init();
  const [result] = await engine.importUrls([LISTING_URL], { ownerId: 'owner-1' });
  assert.deepEqual(calls, ['owner-1'], 'resolved once per owner');
  const checks = result.health.find((s) => s.axis === 'allowed').checks.map((c) => c.id);
  assert.ok(checks.includes('allowed.claims-canonical'), 'the canonical checks ran');
});
