/**
 * a generic 200 must not establish identity when the host supplies an identity policy.
 *
 * Earlier results from the built CLI against an HTTP fixture and a filesystem store:
 * the URL for a listing that stopped answering our page read
 *
 *   check — URL now serves ANOTHER company
 *     listing.name = "Acme Widgets"   allowed: healthy (90)   content: healthy (100)
 *     drift: {"cosmetic":1,"material":3,"policy":0,"liveness":0} [name,title,description,claims]
 *   check — URL now serves a GENERIC 200 SHELL
 *     content: healthy (100)
 *     drift: {"cosmetic":1,"material":4,"policy":0,"liveness":0} [name,title,description,claims,links]
 *
 * Another company's profile and a generic directory shell both graded the listing healthy and both
 * proposed its name, title, description and claims as *material corrections*. Identity is now a port:
 * the host supplies the expectation (approved name, approved aliases, the surface's own names) and
 * `judgeIdentity` reads the document against it, deterministically. An `unrelated` or `unknown`
 * document is kept as evidence and can never grade the listing, overwrite its name, serve as a content
 * baseline or start a correction. No policy configured → every observation and grade is unchanged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  MemoryStore,
  PresenceEngine,
  computeHealth,
  contentChecks,
  extractFacts,
  expectationIdentityPolicy,
  identityBlocksFacts,
  judgeIdentity,
  nextStepFor,
  normalizeIdentityName,
  servesContent,
} from '../dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => readFileSync(join(here, 'fixtures', 'identity', name), 'utf8');
const EXPECTATION = JSON.parse(fixture('expectation.json'));
/** What the host says this listing is — ordinary data, shared by every case below. */
const expectation = { name: EXPECTATION.name, aliases: EXPECTATION.aliases, shellNames: EXPECTATION.shellNames };
const URL_PIN = 'https://directory.example/partners/acme';
const factsOf = (name) => extractFacts(fixture(name), URL_PIN);
const verdictOf = (name) =>
  judgeIdentity({ expectation, facts: factsOf(name), policy: 'expectation' }).verdict;

/* ------------------------------------------------------------------ pure */

test('the four shared fixtures read as confirmed, alias, unrelated and unknown', () => {
  assert.equal(verdictOf('acme-profile.html'), 'confirmed');
  assert.equal(verdictOf('acme-alias.html'), 'alias');
  assert.equal(verdictOf('globex-profile.html'), 'unrelated');
  assert.equal(verdictOf('directory-shell.html'), 'unknown');
});

test('every verdict carries the reason and the evidence a reviewer needs', () => {
  const confirmed = judgeIdentity({ expectation, facts: factsOf('acme-profile.html'), policy: 'expectation' });
  assert.match(confirmed.reason, /names this listing: "Acme Widgets"/);
  assert.equal(confirmed.matched, 'Acme Widgets');
  assert.equal(confirmed.evidence.expected, 'Acme Widgets');

  const alias = judgeIdentity({ expectation, facts: factsOf('acme-alias.html'), policy: 'expectation' });
  assert.match(alias.reason, /approved alias of this listing: "Acme Widget Company"/);

  const unrelated = judgeIdentity({ expectation, facts: factsOf('globex-profile.html'), policy: 'expectation' });
  assert.match(unrelated.reason, /names "Globex Corporation", not this listing \("Acme Widgets"\)/);
  assert.equal(unrelated.seen, 'Globex Corporation');

  const shell = judgeIdentity({ expectation, facts: factsOf('directory-shell.html'), policy: 'expectation' });
  assert.equal(shell.verdict, 'unknown');
  assert.match(shell.reason, /carries the surface's own identity \("Partner Directory"\), not a listing's/);
  assert.equal(shell.policy, 'expectation');
});

test('a name is compared as a name: case, accents, brand marks and punctuation are not it', () => {
  assert.equal(normalizeIdentityName('Acme Widgets®, Inc.'), 'acme widgets inc');
  assert.equal(normalizeIdentityName('ACME   Widgets'), 'acme widgets');
  assert.equal(normalizeIdentityName('Café Brünch'), 'cafe brunch');
  assert.notEqual(normalizeIdentityName('Acme Widgets Global'), normalizeIdentityName('Acme Widgets'));
  // A whole-string comparison: a subtitle or a longer name is a different identity, not a match.
  const facts = { ...factsOf('acme-profile.html'), name: 'Acme Widgets Global', headings: [], title: 'Acme Widgets Global' };
  assert.equal(judgeIdentity({ expectation, facts, policy: 'expectation' }).verdict, 'unrelated');
});

test('an empty expectation, and a page that names nothing, are unknown — never confirmed', () => {
  const blank = judgeIdentity({
    expectation: { name: '   ' },
    facts: factsOf('acme-profile.html'),
    policy: 'expectation',
  });
  assert.equal(blank.verdict, 'unknown');
  assert.match(blank.reason, /supplied no name for this listing/);

  const empty = { name: null, title: null, description: null, canonical: null, headings: [], categories: [], claims: [], links: [], images: [], jsonLdTypes: [], lang: null };
  const nothing = judgeIdentity({ expectation, facts: empty, policy: 'expectation' });
  assert.equal(nothing.verdict, 'unknown');
  assert.match(nothing.reason, /names no listing at all/);
});

test('servesContent and identityBlocksFacts agree: an unconfirmed document is not this listing content', () => {
  const base = { httpStatus: 200 };
  assert.equal(servesContent(base), true);
  assert.equal(servesContent({ ...base, identity: { verdict: 'confirmed' } }), true);
  assert.equal(servesContent({ ...base, identity: { verdict: 'alias' } }), true);
  assert.equal(servesContent({ ...base, identity: { verdict: 'unrelated' } }), false);
  assert.equal(servesContent({ ...base, identity: { verdict: 'unknown' } }), false);
  assert.equal(servesContent({ httpStatus: 204 }), false);
  assert.equal(identityBlocksFacts({ verdict: 'confirmed' }), false);
  assert.equal(identityBlocksFacts({ verdict: 'unrelated' }), true);
  assert.equal(identityBlocksFacts(null), false);
});

/* ------------------------------------------------------------------ engine */

/** A fetcher that answers from a mutable page, without a socket, for the store-level cases. */
function fetcherFor(pages) {
  return {
    fetch: async (request) => {
      const body = pages.current;
      return {
        url: request.url,
        finalUrl: request.url,
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body,
        bytes: Buffer.byteLength(body),
        fetchedAt: new Date().toISOString(),
        durationMs: 1,
        redirects: [],
        attempts: 1,
      };
    },
  };
}

test('an import that lands on a shell never names the listing and never verifies it', async () => {
  const pages = { current: fixture('directory-shell.html') };
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(pages),
    identity: expectationIdentityPolicy({ expectation: () => expectation }),
  });
  await engine.init();
  const [result] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  assert.equal(result.observation.identity.verdict, 'unknown');
  assert.equal(result.listing.name, null, 'the shell title is not the listing name');
  assert.equal(result.listing.status, 'target', 'a page nobody confirmed does not verify a listing');
  assert.equal(result.health.find((score) => score.axis === 'content').status, 'blocked');
});

test('a confirmed page gets an informational identity row and grades exactly as before', async () => {
  const pages = { current: fixture('acme-profile.html') };
  const fetcher = fetcherFor(pages);
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    identity: expectationIdentityPolicy({ expectation: () => expectation }),
  });
  await engine.init();
  const [result] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  assert.equal(result.listing.name, 'Acme Widgets');
  assert.equal(result.listing.status, 'verified');
  assert.equal(result.observation.identity.verdict, 'confirmed');
  const content = result.health.find((score) => score.axis === 'content');
  const row = content.checks.find((check) => check.id === 'content.identity');
  assert.equal(row.ok, true);
  assert.equal(row.weight, 0, 'identity can never lift a score');
  assert.match(row.detail, /names this listing: "Acme Widgets"/);
  assert.equal(content.status, 'healthy', 'a confirmed page grades as it always did');
});

test('a URL that starts serving another company cannot grade, rename, or propose an edit', async () => {
  const pages = { current: fixture('acme-profile.html') };
  const fetcher = fetcherFor(pages);
  const store = new MemoryStore();
  const engine = new PresenceEngine({
    store,
    fetcher,
    identity: expectationIdentityPolicy({ expectation: () => expectation }),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  const listingId = imported.listing.id;

  pages.current = fixture('globex-profile.html');
  const [checked] = await engine.check({ ids: [listingId] });

  assert.equal(checked.listing.name, 'Acme Widgets', 'the approved name is not overwritten by another company');
  assert.equal(checked.observation.identity.verdict, 'unrelated');
  const content = checked.health.find((score) => score.axis === 'content');
  assert.equal(content.status, 'unhealthy');
  assert.equal(content.score, 0, 'no document of ours was read, so nothing passed');
  const identityRow = content.checks.find((check) => check.id === 'content.identity');
  assert.equal(identityRow.ok, false);
  assert.match(identityRow.detail, /the page names "Globex Corporation", not this listing \("Acme Widgets"\)/);
  assert.equal(identityRow.evidence.verdict, 'unrelated');
  const allowed = checked.health.find((score) => score.axis === 'allowed');
  assert.equal(allowed.status, 'blocked', 'the surface rules cannot be graded off an unrelated page');
  assert.ok(allowed.checks.some((check) => check.id === 'allowed.rules-unmeasured' && check.blocked));

  // No correction: liveness and final URL only, and the report says why content was skipped.
  assert.deepEqual(checked.drift.counts, { cosmetic: 0, material: 0, policy: 0, liveness: 0 });
  assert.deepEqual(checked.drift.changes, []);
  assert.match(checked.drift.contentSkipped, /could not confirm the page is this listing \(unrelated:/);

  const detail = await engine.detail(listingId);
  assert.equal(detail.observations.length, 2, 'the evidence is kept, not discarded');
  assert.ok(!detail.events.some((event) => event.type === 'drift'), 'an unrelated page never starts a correction');
  const check = detail.events.find((event) => event.type === 'checked');
  assert.equal(check.data.identity.verdict, 'unrelated');
});

test('the last confirmed page is still the baseline, so recovery reports no false edits', async () => {
  const pages = { current: fixture('acme-profile.html') };
  const fetcher = fetcherFor(pages);
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    identity: expectationIdentityPolicy({ expectation: () => expectation }),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  const listingId = imported.listing.id;

  pages.current = fixture('globex-profile.html');
  await engine.check({ ids: [listingId] });
  pages.current = fixture('acme-profile.html');
  const [recovered] = await engine.check({ ids: [listingId] });

  assert.equal(recovered.observation.identity.verdict, 'confirmed');
  assert.deepEqual(recovered.drift.changes, [], 'the real page is compared with the last real page, not with Globex');
  assert.equal(recovered.drift.contentSkipped, null);
  assert.equal(recovered.drift.contentFrom.observationId, imported.observation.id);
  assert.equal(recovered.health.find((score) => score.axis === 'content').status, 'healthy');
});

test('a generic 200 shell is blocked, not healthy, and its title is never the listing name', async () => {
  const pages = { current: fixture('acme-profile.html') };
  const fetcher = fetcherFor(pages);
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    identity: expectationIdentityPolicy({ expectation: () => expectation }),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  const listingId = imported.listing.id;

  pages.current = fixture('directory-shell.html');
  const [checked] = await engine.check({ ids: [listingId] });

  assert.equal(checked.observation.identity.verdict, 'unknown');
  const content = checked.health.find((score) => score.axis === 'content');
  assert.equal(content.status, 'blocked');
  const row = content.checks.find((check) => check.id === 'content.identity');
  assert.equal(row.ok, null);
  assert.equal(row.blocked, true);
  assert.match(row.detail, /a generic page cannot confirm which listing it is/);
  assert.equal(checked.drift.counts.material, 0);

  const step = nextStepFor({ listing: checked.listing, health: checked.health, drift: checked.drift });
  assert.equal(step.stage, 'blocked');
  assert.equal(step.label, 'Unconfirmed');
  assert.match(step.action, /Confirm the page still carries this listing/);

  // A re-import of the shell updates nothing: no name, no status, no verified.
  const [reimport] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  assert.equal(reimport.listing.name, 'Acme Widgets');
  assert.equal(reimport.listing.status, 'verified');
  assert.equal(reimport.observation.identity.verdict, 'unknown');
});

test('the next step for an unrelated page sends a person to the address, not to the copy', async () => {
  const pages = { current: fixture('acme-profile.html') };
  const fetcher = fetcherFor(pages);
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    identity: expectationIdentityPolicy({ expectation: () => expectation }),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  pages.current = fixture('globex-profile.html');
  const [checked] = await engine.check({ ids: [imported.listing.id] });
  const step = nextStepFor({ listing: checked.listing, health: checked.health, drift: checked.drift });
  assert.equal(step.stage, 'moved');
  assert.match(step.action, /Confirm where this listing lives now, or re-pin its URL/);
});

test('without a policy nothing changes: no identity recorded, no identity row, no rename gate', async () => {
  const pages = { current: fixture('globex-profile.html') };
  const engine = new PresenceEngine({ store: new MemoryStore(), fetcher: fetcherFor(pages) });
  await engine.init();
  const [result] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  assert.equal(result.observation.identity, undefined);
  const content = result.health.find((score) => score.axis === 'content');
  assert.equal(content.checks.some((check) => check.id === 'content.identity'), false);
});

test('a policy that cannot answer leaves the page unconfirmed, never confirmed', async () => {
  const pages = { current: fixture('acme-profile.html') };
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(pages),
    identity: expectationIdentityPolicy({
      expectation: () => {
        throw new Error('approved facts unavailable');
      },
    }),
  });
  await engine.init();
  const [result] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  assert.equal(result.observation.identity.verdict, 'unknown');
  assert.match(result.observation.identity.reason, /approved facts unavailable/);
  assert.equal(result.health.find((score) => score.axis === 'content').status, 'blocked');
});

test('a policy with no expectation for this listing records nothing and grades as before', async () => {
  const pages = { current: fixture('acme-profile.html') };
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(pages),
    identity: expectationIdentityPolicy({ expectation: () => null }),
  });
  await engine.init();
  const [result] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  assert.equal(result.observation.identity, undefined);
  assert.equal(result.health.find((score) => score.axis === 'content').status, 'healthy');
});

test('the rows are pure: computeHealth grades an identity-blocked document the same way the engine does', async () => {
  const facts = factsOf('globex-profile.html');
  const observation = {
    id: 'obs_identity_pure',
    listingId: 'lst_pure',
    url: URL_PIN,
    fetchedAt: '2026-12-14T03:00:00.000Z',
    httpStatus: 200,
    contentType: 'text/html; charset=utf-8',
    bytes: 500,
    contentHash: 'x',
    facts,
    fetch: { mode: 'third-party', finalUrl: URL_PIN, attempts: 1, redirects: [], durationMs: 1, userAgent: 'test', respectRobots: true },
    snapshotId: null,
    rawHtml: null,
    identity: judgeIdentity({ expectation, facts, policy: 'expectation' }),
  };
  const listing = {
    id: 'lst_pure',
    url: URL_PIN,
    type: 'partner_directory',
    name: 'Acme Widgets',
    ownerId: 'alice',
    claimState: 'claimable',
    status: 'verified',
    howWeKnow: 'imported',
    programUrl: null,
    lastCheckedAt: observation.fetchedAt,
    createdAt: observation.fetchedAt,
    updatedAt: observation.fetchedAt,
    tags: [],
  };
  const rows = contentChecks({ listing, observation });
  const identityRow = rows.find((row) => row.id === 'content.identity');
  assert.equal(identityRow.ok, false);
  assert.ok(rows.filter((row) => row.id !== 'content.identity').every((row) => row.ok === null && row.inapplicable));
  const scores = computeHealth({ listing, observation });
  assert.equal(scores.find((score) => score.axis === 'content').status, 'unhealthy');
});

/* --------------------------------------- a page has one subject, and a mention is not a claim */

/** The reported shape, verbatim: a secondary h2 appended before the closing body tag. */
const withAppendedHeading = (name, text) => fixture(name).replace(/<\/body>/i, `  <h2>${text}</h2>\n</body>`);
/** The same profile, served under the directory's own site branding instead of its own name. */
const underSiteBranding = (name, siteName) =>
  fixture(name).replace(/property="og:site_name" content="[^"]*"/, `property="og:site_name" content="${siteName}"`);
const judgeHtml = (html) => judgeIdentity({ expectation, facts: extractFacts(html, URL_PIN), policy: 'expectation' });

test('an appended secondary heading cannot confirm a page whose subject is another company', () => {
  const facts = extractFacts(withAppendedHeading('globex-profile.html', 'Acme Widgets'), URL_PIN);
  assert.deepEqual(facts.headings, ['Globex Corporation', 'Acme Widgets'], 'the mention really is on the page');
  const judged = judgeIdentity({ expectation, facts, policy: 'expectation' });
  assert.equal(judged.verdict, 'unrelated');
  assert.equal(judged.seen, 'Globex Corporation');
  assert.equal(judged.evidence.subject, 'Globex Corporation');
  assert.equal(judged.evidence.subjectSource, 'name');
  assert.deepEqual(judged.evidence.mentions, [{ source: 'heading', value: 'Acme Widgets' }]);
  assert.match(judged.reason, /names "Globex Corporation" as its subject, not this listing \("Acme Widgets"\)/);
  assert.match(judged.reason, /appears only in a mention/);
});

test('an appended secondary heading cannot turn a generic shell into this listing', () => {
  const shell = judgeHtml(withAppendedHeading('directory-shell.html', 'Acme Widgets'));
  assert.equal(shell.verdict, 'unknown', 'a listing the surface mentions is not the subject of the shell');
  assert.match(shell.reason, /carries the surface's own identity \("Partner Directory"\), not a listing's/);
  // An approved alias mentioned on the same shell is not an alias confirmation either.
  assert.equal(judgeHtml(withAppendedHeading('directory-shell.html', 'Acme Widget Company')).verdict, 'unknown');
});

test('an unrelated primary subject stays unrelated when an approved alias appears in its related listings', () => {
  const judged = judgeHtml(withAppendedHeading('globex-profile.html', 'Acme Widget Company'));
  assert.equal(judged.verdict, 'unrelated');
  assert.equal(judged.matched, null, 'an approved alias in a related-listings block is not a confirmation');
  assert.deepEqual(judged.evidence.mentions, [{ source: 'heading', value: 'Acme Widget Company' }]);

  // The same alias is still accepted where it is the page's own subject…
  assert.equal(verdictOf('acme-alias.html'), 'alias');
  // …and a mention of the approved name cannot upgrade that alias page to `confirmed`.
  const aliasPage = judgeHtml(withAppendedHeading('acme-alias.html', 'Acme Widgets'));
  assert.equal(aliasPage.verdict, 'alias');
  assert.equal(aliasPage.matched, 'Acme Widget Company');
});

test('a valid profile served under the directory site branding is still confirmed', () => {
  const facts = extractFacts(underSiteBranding('acme-profile.html', 'Partner Directory'), URL_PIN);
  assert.equal(facts.name, 'Partner Directory', 'the site name really is the branding');
  const judged = judgeIdentity({ expectation, facts, policy: 'expectation' });
  assert.equal(judged.verdict, 'confirmed');
  assert.equal(judged.matched, 'Acme Widgets');
  assert.equal(judged.evidence.subjectSource, 'heading', 'the lead heading carries the listing under branding');

  const aliasBranded = judgeHtml(underSiteBranding('acme-alias.html', 'Partner Directory'));
  assert.equal(aliasBranded.verdict, 'alias');
  assert.equal(aliasBranded.matched, 'Acme Widget Company');
});

test('a mention on an unrelated page never becomes a baseline, and never renames the listing', async () => {
  const pages = { current: fixture('acme-profile.html') };
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher: fetcherFor(pages),
    identity: expectationIdentityPolicy({ expectation: () => expectation }),
  });
  await engine.init();
  const [imported] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  const listingId = imported.listing.id;

  pages.current = withAppendedHeading('globex-profile.html', 'Acme Widgets');
  const [checked] = await engine.check({ ids: [listingId] });
  assert.equal(checked.listing.name, 'Acme Widgets', 'a mention never renames the listing');
  assert.equal(checked.observation.identity.verdict, 'unrelated');
  const content = checked.health.find((score) => score.axis === 'content');
  assert.equal(content.status, 'unhealthy');
  assert.equal(content.score, 0);
  assert.deepEqual(checked.drift.changes, [], 'a mention on another company page starts no correction');
  assert.equal(checked.drift.counts.material, 0);
  assert.match(checked.drift.contentSkipped, /could not confirm the page is this listing \(unrelated/);

  // The last real page is still the baseline: coming back reports no false edits.
  pages.current = fixture('acme-profile.html');
  const [recovered] = await engine.check({ ids: [listingId] });
  assert.equal(recovered.observation.identity.verdict, 'confirmed');
  assert.deepEqual(recovered.drift.changes, []);
  assert.equal(recovered.drift.contentFrom.observationId, imported.observation.id);
});

test('without a policy the appended-heading page grades exactly as it did: the opt-out is untouched', async () => {
  const pages = { current: withAppendedHeading('globex-profile.html', 'Acme Widgets') };
  const engine = new PresenceEngine({ store: new MemoryStore(), fetcher: fetcherFor(pages) });
  await engine.init();
  const [result] = await engine.importUrls([URL_PIN], { ownerId: 'alice', type: 'partner_directory' });
  assert.equal(result.observation.identity, undefined);
  assert.equal(result.health.find((score) => score.axis === 'content').status, 'healthy');
});
