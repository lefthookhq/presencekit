import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextStepFor,
  summariseSteps,
  NEXT_STEP_STAGES,
  NEXT_STEP_TONES,
  ALLOWED_TRANSITIONS,
} from '../dist/index.js';

const listing = (over = {}) => ({
  claimState: 'claimed',
  lastCheckedAt: '2026-12-08T00:00:00.000Z',
  status: 'live',
  ...over,
});

const score = (axis, status, over = {}) => ({
  listingId: 'lst_1',
  observationId: 'obs_1',
  axis,
  score: status === 'healthy' ? 100 : status === 'unhealthy' ? 30 : 75,
  status,
  checks: [],
  computedAt: '2026-12-08T00:00:00.000Z',
  ...over,
});

const NOW = new Date('2026-12-08T12:00:00.000Z');
const run = (input) => nextStepFor({ now: NOW, ...input });

// Pin the complete instruction, including its action and tone.
const assertStep = (step, expected) => assert.deepEqual(step, expected);

test('next step: a listing nobody has looked at says so, and asks for a check', () => {
  const step = run({ listing: listing({ lastCheckedAt: null }), health: [] });
  assertStep(step, {
    stage: 'to-check',
    label: 'Not checked',
    action: 'Run the first check on this URL.',
    tone: 'action',
  });
});

test('next step: a refused page is blocked, never "needs fixing"', () => {
  const allowed = score('allowed', 'blocked', {
    score: null,
    checks: [
      {
        id: 'allowed.access',
        axis: 'allowed',
        ok: false,
        blocked: true,
        weight: 3,
        detail: 'HTTP 403: access refused',
        evidence: { status: 403 },
      },
    ],
  });
  const step = run({ listing: listing(), health: [allowed, score('content', 'unhealthy')] });
  assertStep(step, {
    stage: 'blocked',
    label: 'Blocked',
    action: 'The page refused us (HTTP 403) — ask the partner for access, or use the renderer.',
    tone: 'blocked',
  });
});

test('next step: a block with no status still says where to go, without inventing a code', () => {
  const allowed = score('allowed', 'blocked', {
    score: null,
    checks: [{ id: 'allowed.access', axis: 'allowed', ok: false, blocked: true, weight: 3, detail: 'no status' }],
  });
  const step = run({ listing: listing(), health: [allowed] });
  assertStep(step, {
    stage: 'blocked',
    label: 'Blocked',
    action: 'The page refused us — ask the partner for access, or use the renderer.',
    tone: 'blocked',
  });
});

test('next step: an unclaimed listing with a defect leads with the defect, then names the claim', () => {
  const content = score('content', 'unhealthy', {
    checks: [{ id: 'content.copy-length', axis: 'content', ok: false, weight: 2, detail: 'description 64 chars, program expects at least 80' }],
  });
  const step = run({ listing: listing({ claimState: 'claimable' }), health: [score('allowed', 'healthy'), content] });
  assertStep(step, {
    stage: 'fix',
    label: 'Copy wrong',
    action: 'content.copy-length: description 64 chars, program expects at least 80 Then claim the listing to submit it.',
    tone: 'action',
  });
});

test('next step: an unclaimed listing with nothing wrong says claim, not live', () => {
  const step = run({ listing: listing({ claimState: 'claimable' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'claim',
    label: 'Unclaimed',
    action: 'Nothing is broken. Claim this listing so a future change can be corrected here.',
    tone: 'action',
  });
});

test('next step: a page the partner is reviewing is their turn, not "nothing to do"', () => {
  const step = run({ listing: listing({ status: 'in_review' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'submitted',
    label: 'In review',
    action: 'The partner is reviewing this — nothing to fix until they answer.',
    tone: 'wait',
  });
});

test('next step: an application awaiting review is a wait, and the grade cannot make it ours', () => {
  const step = run({ listing: listing({ status: 'applied' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'submitted',
    label: 'Applied',
    action: 'Applied — waiting for the partner to review; nothing to fix until they answer.',
    tone: 'wait',
  });
});

test('next step: a rejection outranks the claim — you cannot claim your way out of one', () => {
  const step = run({ listing: listing({ status: 'rejected', claimState: 'claimable' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'fix',
    label: 'Rejected',
    action: 'The partner rejected this — re-check the page, fix what is named, then re-verify and re-apply.',
    tone: 'action',
  });
});

test('next step: a declined listing is named declined, and the step is to re-verify', () => {
  const step = run({ listing: listing({ status: 'declined' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'fix',
    label: 'Declined',
    action: 'The program declined this — re-check the page, then re-verify if it still fits.',
    tone: 'action',
  });
});

test('next step: a lapsed listing is not live, however good the grade is', () => {
  const step = run({ listing: listing({ status: 'lapsed' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'fix',
    label: 'Lapsed',
    action: 'This listing lapsed — re-verify it to keep it in the program.',
    tone: 'action',
  });
});

test('next step: a page that checks out but was never submitted is apply, not live', () => {
  const step = run({ listing: listing({ status: 'verified' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'target',
    label: 'Ready to apply',
    action: 'The page checks out — apply to the program, then record the submission.',
    tone: 'action',
  });
});

test('next step: a claimed listing still on the target list says so instead of "nothing to do"', () => {
  const step = run({ listing: listing({ status: 'target' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'target',
    label: 'Target',
    action: 'Not submitted yet — verify the page, then apply to the program.',
    tone: 'action',
  });
});

test('next step: claiming still beats applying for an unclaimed page that simply checks out', () => {
  const step = run({ listing: listing({ status: 'verified', claimState: 'claimable' }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, {
    stage: 'claim',
    label: 'Unclaimed',
    action: 'Nothing is broken. Claim this listing so a future change can be corrected here.',
    tone: 'action',
  });
});

test('next step: every listing status is read, and only `live` may say nothing is left', () => {
  const statuses = Object.keys(ALLOWED_TRANSITIONS);
  assert.equal(statuses.length, 8, 'the status machine is the list: a new status must be read here too');
  const live = [];
  for (const status of statuses) {
    const step = run({ listing: listing({ status }), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
    assert.ok(NEXT_STEP_STAGES.includes(step.stage), `${status} produced an unknown stage: ${step.stage}`);
    assert.ok(NEXT_STEP_TONES.includes(step.tone), `${status} produced an unknown tone: ${step.tone}`);
    if (step.stage === 'live') live.push(status);
  }
  assert.deepEqual(live, ['live'], 'only a live listing, with nothing wrong and a fresh grade, is "Live"');
});

test('next step: a failure becomes one sentence naming the check that failed', () => {
  const content = score('content', 'unhealthy', {
    checks: [
      { id: 'content.title', axis: 'content', ok: true, weight: 1, detail: 'title ok' },
      { id: 'content.copy-length', axis: 'content', ok: false, weight: 2, detail: 'description 64 chars, program expects at least 80' },
    ],
  });
  const step = run({ listing: listing(), health: [score('allowed', 'healthy'), content] });
  assertStep(step, {
    stage: 'fix',
    label: 'Copy wrong',
    action: 'content.copy-length: description 64 chars, program expects at least 80',
    tone: 'action',
  });
});

test('next step: an unhealthy axis with no failing check names the axis instead of the first check', () => {
  const allowed = score('allowed', 'unhealthy', {
    checks: [{ id: 'allowed.access', axis: 'allowed', ok: true, weight: 3, detail: 'reachable', evidence: { status: 200 } }],
  });
  const step = run({ listing: listing(), health: [allowed] });
  assertStep(step, {
    stage: 'fix',
    label: 'Needs fixing',
    action: 'allowed is failing — open the listing to see which check.',
    tone: 'action',
  });
});

test('next step: liveness drift outranks a stale timestamp', () => {
  const step = run({
    listing: listing({ lastCheckedAt: '2026-11-01T00:00:00.000Z' }),
    health: [score('allowed', 'healthy'), score('content', 'healthy')],
    drift: { counts: { liveness: 1, policy: 0, material: 0, cosmetic: 0 }, changes: [] },
  });
  assertStep(step, {
    stage: 'moved',
    label: 'Moved',
    action: 'Review the drift: 1 liveness change since the last check.',
    tone: 'action',
  });
});

test('next step: drift counts more than one change and pluralises once', () => {
  const step = run({
    listing: listing(),
    health: [score('allowed', 'healthy'), score('content', 'healthy')],
    drift: { counts: { liveness: 1, policy: 0, material: 2, cosmetic: 1 }, changes: [] },
  });
  assertStep(step, {
    stage: 'moved',
    label: 'Moved',
    action: 'Review the drift: 1 liveness and 2 material changes since the last check.',
    tone: 'action',
  });
});

test('next step: an old clean grade is reported as stale, not as live', () => {
  const step = run({
    listing: listing({ lastCheckedAt: '2026-11-20T00:00:00.000Z' }),
    health: [score('allowed', 'healthy'), score('content', 'healthy')],
  });
  assertStep(step, {
    stage: 'stale',
    label: 'Stale',
    action: 'Last checked 18 days ago — re-check before trusting this grade.',
    tone: 'action',
  });
});

test("next step: the freshness window is the caller's, and a young grade is still live", () => {
  const young = run({
    listing: listing({ lastCheckedAt: '2026-12-08T00:00:00.000Z' }),
    health: [score('allowed', 'healthy'), score('content', 'healthy')],
    freshnessDays: 30,
  });
  assertStep(young, { stage: 'live', label: 'Live', action: 'Nothing to do.', tone: 'ok' });
  const old = run({
    listing: listing({ lastCheckedAt: '2026-12-07T00:00:00.000Z' }),
    health: [score('allowed', 'healthy'), score('content', 'healthy')],
    freshnessDays: 0.5,
  });
  assertStep(old, {
    stage: 'stale',
    label: 'Stale',
    action: 'Last checked 1 days ago — re-check before trusting this grade.',
    tone: 'action',
  });
});

test('next step: degraded is a polish task, not a failure', () => {
  const allowed = score('allowed', 'degraded', {
    checks: [{ id: 'allowed.required-fields', axis: 'allowed', ok: false, weight: 2, detail: 'core fields present but no canonical URL' }],
  });
  const step = run({ listing: listing(), health: [allowed, score('content', 'healthy')] });
  assertStep(step, {
    stage: 'fix',
    label: 'Polish',
    action: 'allowed.required-fields: core fields present but no canonical URL',
    tone: 'action',
  });
});

test('next step: a degraded axis with no failing check names the axis', () => {
  const content = score('content', 'degraded', {
    checks: [{ id: 'content.title', axis: 'content', ok: true, weight: 1, detail: 'title ok' }],
  });
  const step = run({ listing: listing(), health: [score('allowed', 'healthy'), content] });
  assertStep(step, {
    stage: 'fix',
    label: 'Polish',
    action: 'content is degraded — review the checks.',
    tone: 'action',
  });
});

test('next step: fresh and healthy is the only case that says nothing is left', () => {
  const step = run({ listing: listing(), health: [score('allowed', 'healthy'), score('content', 'healthy')] });
  assertStep(step, { stage: 'live', label: 'Live', action: 'Nothing to do.', tone: 'ok' });
});

test('next step: every declared stage and tone is reachable, and no path invents one', () => {
  const steps = [
    run({ listing: listing({ lastCheckedAt: null }), health: [] }),
    run({
      listing: listing(),
      health: [score('allowed', 'blocked', { score: null, checks: [{ id: 'a', axis: 'allowed', ok: false, blocked: true, weight: 1, detail: 'x' }] })],
    }),
    run({ listing: listing({ claimState: 'claimable' }), health: [score('allowed', 'healthy')] }),
    run({ listing: listing({ status: 'in_review' }), health: [score('allowed', 'healthy')] }),
    run({ listing: listing(), health: [score('allowed', 'unhealthy')] }),
    run({ listing: listing(), health: [score('allowed', 'healthy')], drift: { counts: { liveness: 0, material: 1, policy: 0, cosmetic: 0 }, changes: [] } }),
    run({ listing: listing({ lastCheckedAt: '2026-01-01T00:00:00.000Z' }), health: [score('allowed', 'healthy')] }),
    run({ listing: listing({ status: 'verified' }), health: [score('allowed', 'healthy')] }),
    run({
      listing: listing(),
      health: [
        score('allowed', 'healthy'),
        score('content', 'unknown', {
          checks: [{ id: 'content.no-dead-links', axis: 'content', ok: null, weight: 2, detail: '1 of 3 outbound link(s) checked' }],
        }),
      ],
    }),
    run({ listing: listing(), health: [score('allowed', 'healthy')] }),
  ];
  const stages = new Set(steps.map((step) => step.stage));
  const tones = new Set(steps.map((step) => step.tone));
  // Check that every declared stage and tone is reachable.
  assert.deepEqual([...stages].sort(), [...NEXT_STEP_STAGES].sort());
  assert.deepEqual([...tones].sort(), [...NEXT_STEP_TONES].sort());
  for (const step of steps) {
    assert.ok(step.label.length > 0 && step.label.length <= 20, `label is a column header: ${step.label}`);
    assert.ok(step.action.endsWith('.'), `action is a sentence: ${step.action}`);
  }
});

test('next step: the summary counts in triage order, and every row lands in exactly one bucket', () => {
  const rows = [
    run({ listing: listing({ lastCheckedAt: null }), health: [] }),
    run({ listing: listing({ status: 'in_review' }), health: [score('allowed', 'healthy')] }),
    run({ listing: listing(), health: [score('allowed', 'healthy'), score('content', 'healthy')] }),
    run({
      listing: listing(),
      health: [
        score('allowed', 'blocked', {
          score: null,
          checks: [{ id: 'allowed.access', axis: 'allowed', ok: false, blocked: true, weight: 3, detail: 'refused', evidence: { status: 429 } }],
        }),
      ],
    }),
    run({ listing: listing(), health: [score('allowed', 'healthy'), score('content', 'healthy')] }),
  ];
  const summary = summariseSteps(rows);
  assert.deepEqual(Object.keys(summary).sort(), [...NEXT_STEP_TONES].sort(), 'the summary has one bucket per tone');
  assert.equal(summary.action + summary.blocked + summary.wait + summary.ok, rows.length);
  assert.equal(summary.action, 1);
  assert.equal(summary.blocked, 1);
  assert.equal(summary.ok, 2);
  assert.equal(summary.wait, 1, 'a listing with the partner is counted as waiting, not as done');
});

test('a missing logo names the action and the configured minimum', () => {
  const allowed = score('allowed', 'degraded', { checks: [
    {id:'allowed.asset-spec', ok:false, evidence:{images:[],logoMinPx:512}}
  ]});
  const step = run({ listing:listing(), health:[allowed,score('content','healthy')] });
  assert.equal(step.action, 'Add a logo that meets the 512px minimum.');
});
