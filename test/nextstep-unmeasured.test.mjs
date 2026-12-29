/**
 * A grade that was refused is not a grade that passed.
 *
 * `scoreAxis` refuses to call an axis `healthy` while a check is `ok: null` unless that check is
 * marked `inapplicable`; the axis then reads `unknown`. `nextStepFor` read only `blocked`,
 * `unhealthy` and `degraded`, so an `unknown` grade fell straight through to the sentences that
 * assume a full one. Measured on the engine against a real http fixture — a partner-directory page
 * with three outbound links, checked with `linkBudget: 2`, so `content.no-dead-links` reads
 * "2 of 3 outbound link(s) checked, 1 not checked (link budget)" and the axis is `unknown`:
 *
 *   allowed:healthy  content:unknown  performance:unknown
 *   claimState 'claimable'  status verified → "Nothing is broken. Claim this listing…"
 *   claimState 'claimed'    status verified → "The page checks out — apply to the program…"
 *   claimState 'claimed'    status live     → "Nothing to do."
 *
 * Three different sentences, one grade, and every one of them a pass over evidence the check
 * declined to vouch for. The step is now derived from the axis status: a measured failure still
 * wins (a broken link inside the budget is a fix), a refusal still wins (there is a page, it is not
 * readable), and an incomplete grade names the rule that was never answered and what to re-run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  MemoryStore,
  PresenceEngine,
  nextStepFor,
  summariseSteps,
  createHttpFetcher,
  createHttpLinkChecker,
  NEXT_STEP_STAGES,
  ALLOWED_TRANSITIONS,
} from '../dist/index.js';

const DESCRIPTION =
  'Acme Sync is a partner directory listing with a long enough description to pass the readability floor of forty chars.';
const NOW = new Date('2026-12-13T12:00:00.000Z');

const listing = (over = {}) => ({
  claimState: 'claimed',
  lastCheckedAt: '2026-12-13T00:00:00.000Z',
  status: 'live',
  ...over,
});

const score = (axis, status, over = {}) => ({
  listingId: 'lst_1',
  observationId: 'obs_1',
  axis,
  score: status === 'healthy' ? 100 : status === 'unknown' ? null : 75,
  status,
  checks: [],
  computedAt: '2026-12-13T00:00:00.000Z',
  ...over,
});

const run = (input) => nextStepFor({ now: NOW, ...input });
const assertStep = (step, expected) => assert.deepEqual(step, expected);

/** The rule that was never answered: a row the scorer counted as missing evidence. */
const missingRow = (axis, id, detail) => ({ id, axis, ok: null, weight: 2, detail });

/** A fixture page: three outbound links, one of them dead, and a clean canonical. */
async function fixture() {
  let base = '';
  const server = http.createServer((request, response) => {
    if (request.url === '/robots.txt') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('User-agent: *\nAllow: /\n');
      return;
    }
    if (request.url === '/') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(`<!doctype html><html><head><title>Acme Sync</title>
<meta name="description" content="${DESCRIPTION}">
<link rel="canonical" href="${base}/">
</head><body><h1>Acme Sync</h1><p>${DESCRIPTION}</p>
<a href="/a">a</a><a href="/b">b</a><a href="/dead">dead</a>
<img src="/logo.png" alt="Acme Sync"></body></html>`);
      return;
    }
    if (request.url === '/logo.png') {
      // a 1024x1024 PNG header is all the asset spec reads: the surface's 512px minimum is met, so
      // `allowed` stays healthy and this file keeps testing the content axis alone
      const png = Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        Buffer.from([0, 0, 0, 13]),
        Buffer.from('IHDR', 'ascii'),
        (() => { const b = Buffer.alloc(8); b.writeUInt32BE(1024, 0); b.writeUInt32BE(1024, 4); return b; })(),
        Buffer.alloc(16),
      ]);
      response.writeHead(200, { 'content-type': 'image/png' });
      response.end(png);
      return;
    }
    if (request.url === '/dead') {
      response.writeHead(404, { 'content-type': 'text/html' });
      response.end('<html><body>gone</body></html>');
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<html><body>ok</body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return { url: `${base}/`, close: () => server.close() };
}

async function importPage(url, budget) {
  const fetcher = createHttpFetcher({ minIntervalMs: 0 });
  const engine = new PresenceEngine({
    store: new MemoryStore(),
    fetcher,
    linkChecker: createHttpLinkChecker(fetcher),
    linkBudget: budget,
    linkScope: 'all',
    now: () => NOW,
  });
  await engine.init();
  const [result] = await engine.importUrls([url], { ownerId: 'owner-1', type: 'partner_directory' });
  return { engine, result };
}

test('engine: the measured defect — every "nothing is wrong" sentence over an incomplete grade', async () => {
  const site = await fixture();
  try {
    const { engine, result } = await importPage(site.url, 2);
    const axes = result.health.map((axis) => `${axis.axis}:${axis.status}`).join(' ');
    assert.equal(axes, 'allowed:healthy content:unknown performance:unknown', 'the sample leaves the content axis ungraded');

    const links = result.health
      .find((axis) => axis.axis === 'content')
      .checks.find((row) => row.id === 'content.no-dead-links');
    assert.equal(links.ok, null, JSON.stringify(links));
    assert.equal(
      links.detail,
      '2 of 3 outbound link(s) checked, 1 not checked (link budget): no dead link among those read',
    );

    const expected = {
      stage: 'unmeasured',
      label: 'Incomplete',
      action: `The content grade is incomplete — content.no-dead-links: ${links.detail}. Re-check with the evidence that rule needs.`,
      tone: 'action',
    };

    // The three states the old code answered with three different false sentences.
    const unclaimed = run({ listing: { ...result.listing, claimState: 'claimable', status: 'verified' }, health: result.health });
    assertStep(unclaimed, expected);
    const verified = run({ listing: { ...result.listing, status: 'verified' }, health: result.health });
    assertStep(verified, expected);
    let live = result.listing;
    for (const to of ['applied', 'in_review', 'live']) live = await engine.transition(live.id, to, 'test');
    assert.equal(live.status, 'live');
    assertStep(run({ listing: live, health: result.health }), expected);

    // And a full budget grades the page, so the step moves on.
    const full = await importPage(site.url, 8);
    assert.equal(full.result.health.find((axis) => axis.axis === 'content').status, 'degraded', 'the 404 is found');
    assert.notEqual(run({ listing: full.result.listing, health: full.result.health }).stage, 'unmeasured');
  } finally {
    site.close();
  }
});

test('next step: a measured failure still outranks an incomplete grade', () => {
  const allowed = score('allowed', 'unknown', {
    checks: [missingRow('allowed', 'allowed.claims-permitted', 'no program rules declared')],
  });
  const content = score('content', 'unhealthy', {
    checks: [{ id: 'content.copy-length', axis: 'content', ok: false, weight: 2, detail: 'description 64 chars' }],
  });
  const step = run({ listing: listing(), health: [allowed, content] });
  assertStep(step, {
    stage: 'fix',
    label: 'Copy wrong',
    action: 'content.copy-length: description 64 chars',
    tone: 'action',
  });
});

test('next step: a refusal still outranks an incomplete grade', () => {
  const allowed = score('allowed', 'blocked', {
    score: null,
    checks: [{ id: 'allowed.access', axis: 'allowed', ok: false, blocked: true, weight: 3, detail: 'refused', evidence: { status: 403 } }],
  });
  const content = score('content', 'unknown', {
    checks: [missingRow('content', 'content.no-dead-links', '2 of 3 outbound link(s) checked')],
  });
  const step = run({ listing: listing(), health: [allowed, content] });
  assertStep(step, {
    stage: 'blocked',
    label: 'Blocked',
    action: 'The page refused us (HTTP 403) — ask the partner for access, or use the renderer.',
    tone: 'blocked',
  });
});

test('next step: the incomplete sentence names the axis and the first rule that was never answered', () => {
  const content = score('content', 'unknown', {
    checks: [
      { id: 'content.title-present', axis: 'content', ok: true, weight: 3, detail: 'title present' },
      missingRow('content', 'content.no-dead-links', 'no outbound link resolved: robots.txt refused every link'),
      missingRow('content', 'content.approved-copy', 'approved copy master exists but could not be compared'),
    ],
  });
  const step = run({ listing: listing(), health: [score('allowed', 'healthy'), content] });
  assertStep(step, {
    stage: 'unmeasured',
    label: 'Incomplete',
    action:
      'The content grade is incomplete — content.no-dead-links: no outbound link resolved: robots.txt refused every link. Re-check with the evidence that rule needs.',
    tone: 'action',
  });
});

test('next step: an incomplete axis with no row to name still refuses to say nothing is wrong', () => {
  const content = score('content', 'unknown', { checks: [] });
  const step = run({ listing: listing(), health: [score('allowed', 'healthy'), content] });
  assertStep(step, {
    stage: 'unmeasured',
    label: 'Incomplete',
    action: 'The content grade is incomplete: no check on that axis could be measured. Re-check the page.',
    tone: 'action',
  });
});

test('next step: an inapplicable row is not an unanswered one', () => {
  const content = score('content', 'healthy', {
    score: 100,
    checks: [
      { id: 'content.canonical-matches', axis: 'content', ok: null, weight: 2, detail: 'no canonical link on the page', inapplicable: true },
      { id: 'content.title-present', axis: 'content', ok: true, weight: 3, detail: 'title present' },
    ],
  });
  const step = run({ listing: listing(), health: [score('allowed', 'healthy'), content] });
  assertStep(step, { stage: 'live', label: 'Live', action: 'Nothing to do.', tone: 'ok' });
});

test('next step: the named rule is the missing evidence, never an inapplicable row beside it', () => {
  const content = score('content', 'unknown', {
    checks: [
      { id: 'content.canonical-matches', axis: 'content', ok: null, weight: 2, detail: 'no canonical link on the page', inapplicable: true },
      missingRow('content', 'content.no-dead-links', '2 of 3 outbound link(s) checked, 1 not checked (link budget)'),
    ],
  });
  const step = run({ listing: listing(), health: [score('allowed', 'healthy'), content] });
  assert.deepEqual(step, {
    stage: 'unmeasured',
    label: 'Incomplete',
    action:
      'The content grade is incomplete — content.no-dead-links: 2 of 3 outbound link(s) checked, 1 not checked (link budget). Re-check with the evidence that rule needs.',
    tone: 'action',
  });
});

test('next step: an unknown performance axis is not a work item — it is a ranking signal', () => {
  const performance = score('performance', 'unknown', {
    checks: [missingRow('performance', 'performance.sample', 'no performance provider configured')],
  });
  const step = run({ listing: listing(), health: [score('allowed', 'healthy'), score('content', 'healthy'), performance] });
  assertStep(step, { stage: 'live', label: 'Live', action: 'Nothing to do.', tone: 'ok' });
});

test('next step: an unknown grade outranks a stale one, and a healthy grade is byte-identical', () => {
  const content = score('content', 'unknown', {
    checks: [missingRow('content', 'content.no-dead-links', '2 of 3 outbound link(s) checked, 1 not checked')],
  });
  const stale = run({
    listing: listing({ lastCheckedAt: '2026-11-01T00:00:00.000Z' }),
    health: [score('allowed', 'healthy'), content],
  });
  assert.equal(stale.stage, 'unmeasured', 'an expired grade is a guess; an ungraded one is a gap');

  const sound = run({
    listing: listing({ lastCheckedAt: '2026-11-01T00:00:00.000Z' }),
    health: [score('allowed', 'healthy'), score('content', 'healthy')],
  });
  assertStep(sound, {
    stage: 'stale',
    label: 'Stale',
    action: 'Last checked 42 days ago — re-check before trusting this grade.',
    tone: 'action',
  });
});

test('next step: the new stage is declared, reachable, and the vocabulary stays closed', () => {
  assert.ok(NEXT_STEP_STAGES.includes('unmeasured'));
  const content = score('content', 'unknown', {
    checks: [missingRow('content', 'content.no-dead-links', '1 of 3 outbound link(s) checked')],
  });
  for (const status of Object.keys(ALLOWED_TRANSITIONS)) {
    const step = run({ listing: listing({ status }), health: [score('allowed', 'healthy'), content] });
    assert.equal(step.stage, 'unmeasured', `${status} answered an incomplete grade with ${step.stage}`);
    assert.ok(NEXT_STEP_STAGES.includes(step.stage));
  }
  const summary = summariseSteps([run({ listing: listing(), health: [content] })]);
  assert.deepEqual(summary, { action: 1, blocked: 0, wait: 0, ok: 0 }, 'triage counts it as work');
});
