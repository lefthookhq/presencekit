import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeHealth, profileFor, rulesFor, TYPE_PROFILES, extractFacts } from '../dist/index.js';

const BASE = 'https://directory.example.com/partners/acme-sync';

const TYPES = ['partner_directory', 'industry_directory', 'marketplace', 'review_site', 'app_store', 'other'];

function page({ description, name = 'Acme Sync' }) {
  const meta = description === null ? '' : `<meta name="description" content="${description}" />`;
  return `<!doctype html><html lang="en"><head><title>${name} — partner program</title>${meta}
  <link rel="canonical" href="${BASE}" /></head>
  <body><h1>${name}</h1><img src="/logo.png" alt="${name} logo" /></body></html>`;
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

function observation(html) {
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

function checkFor(scores, axis, id) {
  return scores.find((s) => s.axis === axis).checks.find((c) => c.id === id);
}

test('profiles: every listing type has a default and the copy rule differs per surface', () => {
  for (const type of TYPES) {
    const rules = profileFor(type);
    assert.ok(Array.isArray(rules.requiredFields), `${type} has required fields`);
    assert.ok(rules.requiredFields.includes('name') || rules.requiredFields.length === 0);
  }
  // A directory wants an 80-char blurb; a marketplace card is shorter; a review profile is not the
  // vendor's copy at all, so no length is enforced.
  assert.deepEqual(profileFor('partner_directory').descriptionLengths, [80, 160]);
  assert.deepEqual(profileFor('industry_directory').descriptionLengths, [80, 160]);
  assert.deepEqual(profileFor('marketplace').descriptionLengths, [40, 160]);
  assert.deepEqual(profileFor('app_store').descriptionLengths, [80, 4000]);
  assert.deepEqual(profileFor('review_site').descriptionLengths, []);
  assert.deepEqual(profileFor('other').descriptionLengths, []);
  assert.equal(profileFor('review_site').logoMinPx, null);
  assert.equal(profileFor('app_store').logoMinPx, 1024);
  // No profile requires a canonical tag: no program can ask for one, and `content.canonical-matches`
  // already reports its absence honestly.
  for (const type of TYPES) {
    assert.ok(!profileFor(type).requiredFields.includes('canonical'), `${type} does not require canonical`);
  }
});

test('profiles: profileFor hands out copies, so a caller cannot poison the defaults', () => {
  const rules = profileFor('partner_directory');
  rules.descriptionLengths.push(9999);
  rules.requiredFields.push('jsonLd');
  assert.deepEqual(profileFor('partner_directory').descriptionLengths, TYPE_PROFILES.partner_directory.descriptionLengths);
  assert.ok(!profileFor('partner_directory').requiredFields.includes('jsonLd'));
});

test('profiles: an unknown type falls back to the `other` profile, never to a throw', () => {
  assert.deepEqual(profileFor('not_a_type'), profileFor('other'));
});

test('profiles: the same 50-char blurb fails a directory, passes a marketplace, is inapplicable on a review site', () => {
  const html = page({ description: 'Acme Sync connects your CRM to the tools around it.' }); // 55 chars
  const directory = computeHealth({ listing: listing(), observation: observation(html) });
  assert.equal(checkFor(directory, 'allowed', 'allowed.copy-length').ok, false);

  const marketplace = computeHealth({
    listing: listing({ type: 'marketplace' }),
    observation: observation(html),
  });
  assert.equal(checkFor(marketplace, 'allowed', 'allowed.copy-length').ok, true);

  const review = computeHealth({ listing: listing({ type: 'review_site' }), observation: observation(html) });
  const reviewCheck = checkFor(review, 'allowed', 'allowed.copy-length');
  assert.equal(reviewCheck.ok, null, 'a review profile is written by the reviewer: no copy rule to apply');
  assert.match(reviewCheck.detail, /no copy-length rule/);
});

test('profiles: a surface with no known rules reports copy length as inapplicable, not as unhealthy', () => {
  const html = page({ description: null });
  const scores = computeHealth({ listing: listing({ type: 'other' }), observation: observation(html) });
  const copy = checkFor(scores, 'allowed', 'allowed.copy-length');
  assert.equal(copy.ok, null);
  assert.equal(copy.weight, 1);
  assert.match(copy.detail, /other/);
  // The inapplicable flag lets the axis distinguish a missing rule from missing evidence.
  assert.equal(copy.inapplicable, true);
  // No description is required of an unknown surface either — only the name it has.
  assert.equal(checkFor(scores, 'allowed', 'allowed.required-fields').ok, true);
});

test('profiles: a provider override replaces the type profile wholesale', () => {
  const html = page({ description: 'Acme Sync connects your CRM to the tools around it.' });
  const scores = computeHealth({
    listing: listing({ type: 'marketplace' }),
    observation: observation(html),
    rules: rulesFor('marketplace', {
      programUrl: null,
      shape: 'tech',
      requiredFields: ['name', 'description'],
      bannedClaimPatterns: [],
      descriptionLengths: [500],
      logoMinPx: null,
    }),
  });
  const copy = checkFor(scores, 'allowed', 'allowed.copy-length');
  assert.equal(copy.ok, false, 'the program provider knows better than the type default');
  assert.equal(copy.evidence.target, 500);
});

test('profiles: the content axis keeps a readability floor independent of the program rule', () => {
  const short = page({ description: 'Acme Sync, the CRM connector.' }); // 31 chars
  const scores = computeHealth({ listing: listing({ type: 'other' }), observation: observation(short) });
  const contentCheck = checkFor(scores, 'content', 'content.description-length');
  assert.equal(contentCheck.ok, false, '31 chars is not a readable listing, whatever the surface asks');
  assert.equal(contentCheck.evidence.floor, 40);

  const readable = page({ description: 'Acme Sync connects your CRM to the tools around it.' }); // 55
  assert.equal(
    checkFor(computeHealth({ listing: listing({ type: 'other' }), observation: observation(readable) }), 'content', 'content.description-length').ok,
    true,
  );
});

