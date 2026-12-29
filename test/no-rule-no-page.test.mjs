/**
 * a rule the surface never declared was graded as a rule the page failed.
 *
 * `ProgramRules` carries two nullable rules that mean *this surface asks for nothing*: an empty
 * `descriptionLengths` (a review profile is written by the reviewer; an unknown shape has no rule)
 * and a `logoMinPx: null` (no logo floor). The copy row already answered `ok: null` for the empty
 * list, and the asset row's probe-less branch did too — but the other two branches did not.
 *
 * Measured on a real fixture before the fix, a page with a title, a 109-char description and no
 * image, imported as `review_site` and as `other`:
 *
 *   allowed: unknown (null)          ← could never be anything else
 *   allowed.copy-length  ok=null  inapplicable=undefined
 *       no copy-length rule for a review_site surface: this profile declares no submission description
 *   allowed.asset-spec   ok=false (weight 1)
 *       no image asset found (logo/OG image missing)
 *   nextStep: {"stage":"unmeasured","label":"Incomplete",
 *              "action":"The allowed grade is incomplete — allowed.copy-length: no copy-length rule
 *                        for a review_site surface: …. Re-check with the evidence that rule needs."}
 *
 * Since `5c7bf5f` an unmarked `ok: null` blocks `healthy`, so the "no rule" row alone held the axis
 * at `unknown` for every listing on those two surfaces — and the check recommendation turned that into a work
 * item nobody can do: re-check with evidence for a rule that does not exist. The asset row is the
 * same mistake in the other direction: a rule that *was* declared nowhere was marked **failed**.
 *
 * The contract now: both rows are `ok: null` + `inapplicable` when the surface declares nothing,
 * which is exactly what `5c7bf5f` reserves the flag for ("nothing configured" / "nothing to
 * measure"). A surface that declares a range or a logo minimum is byte-identical to before, an
 * unreadable-but-declared rule (`[80,120,160]`) still blocks, and a measured image still passes.
 *
 * The same principle, measured one row over on the same tick: a page that **did not answer** is not
 * the surface either. A 404 whose whole body was `<title>Not Found</title>` graded
 * `allowed.required-fields: true — required fields present: name` — a pass over a name the error
 * page happened to carry — and read `allowed: degraded (63)` once the no-rule rows stopped counting
 * against it. Those four fact-shaped rows are now `inapplicable` on a non-2xx observation, with
 * `allowed.reachable` carrying the verdict: the same page reads `allowed: unhealthy (40)` for every
 * listing type, and its next step is `allowed.reachable: HTTP 404` rather than a robot-name pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  HttpFetcher,
  HttpImageProbe,
  HttpLinkChecker,
  MemoryStore,
  PresenceEngine,
  nextStepFor,
  profileFor,
  rulesFor,
  scoreAxis,
} from '../dist/index.js';

/* ------------------------------------------------------------------ fixtures */

function png(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8; // bit depth
  bytes[25] = 6; // colour type
  return new Uint8Array(bytes);
}

const DESCRIPTION =
  'Run every partner program from one place, with a real partner portal, co-marketing and a clean revenue share.';

const page = (body) =>
  `<!doctype html><html><head><title>Acme Partner Program</title>` +
  `<meta name="description" content="${DESCRIPTION}"></head><body><h1>Acme Partner Program</h1>${body}</body></html>`;

let SITE;

async function startSite() {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('User-agent: *\nAllow: /\n');
    }
    if (req.url === '/tiny.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(Buffer.from(png(64, 64)));
    }
    if (req.url === '/gone.png') {
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('<title>Not Found</title>');
    }
    if (req.url === '/missing') {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<title>Not Found</title>');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/broken-image') return res.end(page('<img src="/gone.png" alt="logo">'));
    if (req.url === '/tiny-image') return res.end(page('<img src="/tiny.png" alt="logo">'));
    return res.end(page('<p>Join the Acme partner program.</p>'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  SITE = { base: `http://127.0.0.1:${server.address().port}`, hits, server };
}

test.before(startSite);
test.after(() => new Promise((resolve) => SITE.server.close(resolve)));

function engineFor({ probe = false } = {}) {
  const fetcher = new HttpFetcher({ minIntervalMs: 0 });
  return new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    linkChecker: new HttpLinkChecker(fetcher),
    linkBudget: 5,
    ...(probe ? { imageProbe: new HttpImageProbe(fetcher), imageBudget: 1 } : {}),
  });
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

async function inspect({ type, path = '/listing', probe = false, claimState }) {
  const engine = engineFor({ probe });
  const [result] = await engine.importUrls([`${SITE.base}${path}`], {
    ownerId: 'me',
    type,
    ...(claimState ? { claimState } : {}),
  });
  return { health: result.health, listing: result.listing };
}

/* ------------------------------------------------------------------ the two no-rule rows */

test('a surface that declares no description and no logo is not held at unknown', async () => {
  for (const type of ['review_site', 'other']) {
    const { health } = await inspect({ type });
    assert.equal(profileFor(type).logoMinPx, null, `${type} declares no logo minimum`);
    assert.deepEqual(profileFor(type).descriptionLengths, [], `${type} declares no description rule`);

    const copy = row(health, 'allowed.copy-length');
    assert.equal(copy.ok, null);
    assert.equal(copy.inapplicable, true, `${type}: no declared rule is nothing to measure`);
    assert.match(copy.detail, /no copy-length rule/);

    const asset = row(health, 'allowed.asset-spec');
    assert.equal(asset.ok, null, `${type}: nothing was asked for, so nothing can fail`);
    assert.equal(asset.inapplicable, true);
    assert.match(asset.detail, /this surface declares no logo minimum, so the asset spec is not applicable/);
    assert.deepEqual(asset.evidence, { images: [], logoMinPx: null, measured: false });

    const allowed = axis(health, 'allowed');
    assert.equal(allowed.status, 'healthy', `${type}: the allowed axis grades over the rules it has`);
    assert.equal(allowed.score, 100);
  }
});

test('the same two rules still speak on a surface that declares them', async () => {
  const cases = [
    ['partner_directory', 512],
    ['app_store', 1024],
  ];
  for (const [type, min] of cases) {
    const { health } = await inspect({ type });
    const asset = row(health, 'allowed.asset-spec');
    assert.equal(asset.ok, false);
    assert.equal(asset.inapplicable, undefined);
    assert.equal(
      asset.detail,
      `no image asset found (logo/OG image missing); this surface asks for a ${min}px logo minimum`,
    );
    // The copy rule was measured, not excused: a 109-char blurb is inside every declared floor.
    assert.equal(row(health, 'allowed.copy-length').ok, true);
  }
});

test('a rule that was declared but cannot be read still blocks — only silence is excused', () => {
  const rules = rulesFor('partner_directory', {
    programUrl: null,
    shape: 'tech',
    requiredFields: ['name'],
    bannedClaimPatterns: [],
    descriptionLengths: [80, 120, 160],
    logoMinPx: null,
  });
  assert.equal(rules.descriptionLengths.length, 3);
  // The unreadable-pair branch names why it could not grade: `copy-rule-unreadable` is an
  // `unmeasured` reason, so the axis is unknown and carries no score.
  const unmeasured = scoreAxis('allowed', [
    { id: 'allowed.reachable', axis: 'allowed', ok: true, weight: 3, detail: 'HTTP 200' },
    {
      id: 'allowed.copy-length',
      axis: 'allowed',
      ok: null,
      weight: 1,
      reason: 'copy-rule-unreadable',
      detail: 'this surface declares 3 description lengths (80, 120, 160) — not a minimum/ceiling pair this build can grade',
    },
  ]);
  assert.equal(unmeasured.status, 'unknown');
  assert.equal(unmeasured.score, null);
  // Silence is the inapplicable family: `no-copy-rule` says nothing was asked, so the axis grades
  // over what it measured.
  assert.equal(
    scoreAxis('allowed', [
      { id: 'allowed.reachable', axis: 'allowed', ok: true, weight: 3, detail: 'HTTP 200' },
      { id: 'allowed.copy-length', axis: 'allowed', ok: null, weight: 1, reason: 'no-copy-rule', inapplicable: true, detail: 'no copy rule' },
    ]).status,
    'healthy',
  );
});

/* ------------------------------------------------------------------ the asset branches over */

test('an image that did not answer is evidence, not a failed rule, on a no-minimum surface', async () => {
  const { health } = await inspect({ type: 'review_site', path: '/broken-image', probe: true });
  const asset = row(health, 'allowed.asset-spec');
  assert.equal(asset.ok, null);
  assert.equal(asset.inapplicable, true);
  assert.match(asset.detail, /^1 image asset\(s\) found but none answered \(HTTP 404\)/);
  assert.match(asset.detail, /this surface declares no logo minimum, so the asset spec is not graded/);
  assert.equal(asset.evidence.assets[0].status, 404, 'the broken image is still named');
  assert.equal(axis(health, 'allowed').status, 'healthy');
});

test('the same broken image still fails a surface that asked for a logo', async () => {
  const { health } = await inspect({ type: 'partner_directory', path: '/broken-image', probe: true });
  const asset = row(health, 'allowed.asset-spec');
  assert.equal(asset.ok, false);
  assert.equal(asset.detail, '1 image asset(s) found but none answered (HTTP 404)');
});

test('a measured image on a no-minimum surface is inapplicable, not a pass', async () => {
  // Changed by the review of PR #4: "this surface declares no logo minimum" means there is no spec
  // to grade. The reading is still named for the reader, but the row cannot pass a rule the surface
  // never declared — and it must not sit unmarked-null either, which would block the axis.
  const { health } = await inspect({ type: 'review_site', path: '/tiny-image', probe: true });
  const asset = row(health, 'allowed.asset-spec');
  assert.equal(asset.ok, null);
  assert.equal(asset.inapplicable, true);
  assert.match(asset.detail, /64×64 image asset read \(png\); this surface declares no logo minimum/);
});

/* ------------------------------------------------------------------ a page that never arrived */

test('a 404 is not the surface: its fact-shaped rules are unread, and reachability decides', async () => {
  for (const type of ['review_site', 'partner_directory', 'other']) {
    const { health } = await inspect({ type, path: '/missing' });
    const allowed = axis(health, 'allowed');
    const reach = row(health, 'allowed.reachable');
    assert.equal(reach.ok, false);
    assert.equal(reach.detail, 'HTTP 404');

    for (const id of ['allowed.required-fields', 'allowed.claims-permitted', 'allowed.copy-length', 'allowed.asset-spec']) {
      const check = row(health, id);
      assert.equal(check.ok, null, `${type}: ${id} over an error page is not a verdict`);
      assert.equal(check.inapplicable, true, `${type}: ${id}`);
      assert.match(check.detail, /the page did not answer \(HTTP 404\)/, `${type}: ${id}`);
    }
    // The listing's own record does not come from the page and is still graded.
    assert.equal(row(health, 'allowed.claim-state').ok, true);
    assert.equal(row(health, 'allowed.status-settled').ok, true);

    // 2 of 5 weight — a dead page is unhealthy, not "63" from a name an error page happened to carry.
    assert.equal(allowed.status, 'unhealthy', `${type}: ${allowed.status} ${allowed.score}`);
    assert.equal(allowed.score, 40);

    const step = nextStepFor({
      listing: { claimState: 'claimable', lastCheckedAt: new Date().toISOString(), status: 'target' },
      health,
      drift: null,
    });
    assert.equal(step.stage, 'fix');
    assert.match(step.action, /^allowed\.reachable: HTTP 404/);
  }
});

test('a reachable page still grades every fact rule — the unread path is only for no answer', async () => {
  const { health } = await inspect({ type: 'partner_directory' });
  for (const id of ['allowed.required-fields', 'allowed.copy-length', 'allowed.asset-spec']) {
    const check = row(health, id);
    assert.equal(check.inapplicable, undefined, id);
    assert.notEqual(check.ok, null, `${id} was measured on a 200`);
  }
});

/* ------------------------------------------------------------------ the sentence a person reads */

test('the next step is not "Incomplete" over a rule the surface never declared', async () => {
  const { health, listing } = await inspect({ type: 'review_site', claimState: 'claimed' });
  const step = nextStepFor({
    listing: { claimState: 'claimed', lastCheckedAt: listing.lastCheckedAt, status: 'verified' },
    health,
    drift: null,
  });
  assert.notEqual(step.stage, 'fix', 'no work item for a rule that does not exist');
  assert.doesNotMatch(step.action, /asset-spec|copy-length/);
  assert.doesNotMatch(step.action, /no copy-length rule/);
});

/* ------------------------------------------------------------------ the flags are load-bearing */

test('scoreAxis: the flags the reason derives, not the sentences, are what let the axis grade', async () => {
  const { health } = await inspect({ type: 'review_site' });
  const allowed = axis(health, 'allowed');
  assert.equal(allowed.status, 'healthy');
  // Every row that was not judged carries a typed reason, and the family decided its boolean.
  for (const check of allowed.checks) {
    if (check.ok !== null) continue;
    assert.ok(check.reason, `${check.id} must name why`);
    assert.equal(check.inapplicable, true, `${check.id} carries an inapplicable reason, so the flag is set`);
  }

  // Stripping the flag is a contradiction between reason and boolean: the funnel refuses it, which
  // is the whole point — a consumer can no longer read a pass the reason did not grant.
  const stripped = allowed.checks.map((check) =>
    check.inapplicable ? { ...check, inapplicable: undefined } : check,
  );
  assert.throws(
    () => scoreAxis('allowed', stripped),
    /is inapplicable but the row is not marked inapplicable/,
    'the reason, not a bare boolean, decides the axis',
  );
});

test('every profile that declares nothing declares it in a form both rows now honour', () => {
  for (const type of ['review_site', 'other']) {
    const rules = profileFor(type);
    assert.equal(rules.logoMinPx, null);
    assert.deepEqual(rules.descriptionLengths, []);
  }
  // ...and the two profiles that declare something are not null in either field by accident.
  assert.equal(profileFor('partner_directory').logoMinPx, 512);
  assert.deepEqual(profileFor('partner_directory').descriptionLengths, [80, 160]);
});
