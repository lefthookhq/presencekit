/**
 * The next step: the one sentence a person opening this table needs.
 *
 * Presence grades three axes, and a grade is not an instruction. "content 64" tells a marketer
 * nothing about what to do before lunch; "rewrite the description to the 160-character block" does.
 *
 * This is a pure derivation over facts the engine already holds — listing, three scores, drift and
 * the last observation time. It adds no table, no state machine and no column to migrate: if the
 * inputs change, the answer changes, and there is nothing to get out of sync.
 *
 * Order matters. A page we are refused must never be reported as a page that needs fixing, and a
 * listing nobody has claimed cannot be fixed by editing copy, so claim comes before fix. The
 * submission lifecycle is not derivable from the grade — a perfect page can still be nobody's, or
 * sitting with the partner, or out of the program — so it is read from `listing.status`, and only
 * `live` is allowed to say nothing is left. And a grade the check refused to score (`unknown`) is
 * answered before every sentence that assumes a full one: "nothing is broken", "the page checks
 * out" and "nothing to do" are all claims about a grade, not about the absence of one.
 */

import type { DriftReport, HealthScore, Listing, ListingStatus } from './types.js';

/**
 * Every stage the function can return, as data rather than only a type.
 *
 * The contract tests check that each declared stage is reachable and each result is declared.
 */
export const NEXT_STEP_STAGES = [
  'target',
  'to-check',
  'blocked',
  'claim',
  'submitted',
  'fix',
  'unmeasured',
  'moved',
  'stale',
  'live',
] as const;
export type NextStepStage = (typeof NEXT_STEP_STAGES)[number];

/** `action` = ours to do, `wait` = theirs, `blocked` = nobody's until access changes, `ok` = nothing. */
export const NEXT_STEP_TONES = ['action', 'wait', 'blocked', 'ok'] as const;
export type NextStepTone = (typeof NEXT_STEP_TONES)[number];

export interface NextStep {
  stage: NextStepStage;
  /** Short label for a column: two words at most. */
  label: string;
  /** What to do, in the imperative, with the specific that makes it actionable. */
  action: string;
  tone: NextStepTone;
}

export interface NextStepInput {
  listing: Pick<Listing, 'claimState' | 'lastCheckedAt' | 'status'>;
  health: HealthScore[];
  drift?: DriftReport | null;
  now?: Date;
  /** How long a check stays believable. Seven days is a marketing page's half-life. */
  freshnessDays?: number;
}

const DEFAULT_FRESHNESS_DAYS = 7;

/**
 * The submission lifecycle, as a step. Kept in three tables rather than one switch so the ordering
 * is visible: `WAITING` and `OUT_OF_PROGRAM` are answered **before** the claim step (you cannot
 * claim your way out of a rejection, and a claim cannot move a page the partner already holds),
 * `NOT_SUBMITTED` **after** it (claiming is the cheap first move into a submission).
 *
 * `tone: 'wait'` is the partner's turn; nothing in the grade can make it ours.
 */
const WAITING: Partial<Record<ListingStatus, NextStep>> = {
  applied: {
    stage: 'submitted',
    label: 'Applied',
    action: 'Applied — waiting for the partner to review; nothing to fix until they answer.',
    tone: 'wait',
  },
  in_review: {
    stage: 'submitted',
    label: 'In review',
    action: 'The partner is reviewing this — nothing to fix until they answer.',
    tone: 'wait',
  },
};

const OUT_OF_PROGRAM: Partial<Record<ListingStatus, NextStep>> = {
  rejected: {
    stage: 'fix',
    label: 'Rejected',
    action: 'The partner rejected this — re-check the page, fix what is named, then re-verify and re-apply.',
    tone: 'action',
  },
  declined: {
    stage: 'fix',
    label: 'Declined',
    action: 'The program declined this — re-check the page, then re-verify if it still fits.',
    tone: 'action',
  },
  lapsed: {
    stage: 'fix',
    label: 'Lapsed',
    action: 'This listing lapsed — re-verify it to keep it in the program.',
    tone: 'action',
  },
};

const NOT_SUBMITTED: Partial<Record<ListingStatus, NextStep>> = {
  target: {
    stage: 'target',
    label: 'Target',
    action: 'Not submitted yet — verify the page, then apply to the program.',
    tone: 'action',
  },
  verified: {
    stage: 'target',
    label: 'Ready to apply',
    action: 'The page checks out — apply to the program, then record the submission.',
    tone: 'action',
  },
};

export function nextStepFor({
  listing,
  health,
  drift = null,
  now = new Date(),
  freshnessDays = DEFAULT_FRESHNESS_DAYS,
}: NextStepInput): NextStep {
  const axes = new Map(health.map((score) => [score.axis, score]));
  const allowed = axes.get('allowed');
  const content = axes.get('content');

  // 1. nothing observed yet — the only honest instruction is to look
  const checkedAt = listing.lastCheckedAt ? Date.parse(listing.lastCheckedAt) : NaN;
  if (!Number.isFinite(checkedAt)) {
    return {
      stage: 'to-check',
      label: 'Not checked',
      action: 'Run the first check on this URL.',
      tone: 'action',
    };
  }

  // 2. the page is not this listing, or cannot be shown to be one: no copy work, no submission and
  //    no grade — a person has to confirm where the listing lives. The row exists only when a host
  //    identity policy is configured, so this branch is inert for a kit without one.
  const identityRow = [...(allowed?.checks ?? []), ...(content?.checks ?? [])].find(
    (row) => row.id === 'content.identity' && typeof row.evidence?.verdict === 'string',
  );
  const verdict = identityRow?.evidence?.verdict;
  if (identityRow && verdict === 'unrelated') {
    return {
      stage: 'moved',
      label: 'Moved',
      action: `${identityRow.detail}. Confirm where this listing lives now, or re-pin its URL.`,
      tone: 'action',
    };
  }
  if (identityRow && verdict === 'unknown') {
    return {
      stage: 'blocked',
      label: 'Unconfirmed',
      action: `${identityRow.detail}. Confirm the page still carries this listing before treating the grade as real.`,
      tone: 'action',
    };
  }

  // 3. access refused: there is a page, we cannot see it, and no amount of copy work helps
  if (allowed?.status === 'blocked') {
    const blocker = allowed.checks.find((check) => check.blocked);
    const status = blocker?.evidence?.status;
    // A 204/205 answered with no representation: nothing refused us and there is no document, so
    // "ask the partner for access" would send the reader the wrong way.
    if (blocker?.evidence?.noContent === true) {
      return {
        stage: 'blocked',
        label: 'Blocked',
        action: `The URL answered with no content (HTTP ${status}) — nothing could be read; check that this URL still serves the listing page.`,
        tone: 'blocked',
      };
    }
    return {
      stage: 'blocked',
      label: 'Blocked',
      action: `The page refused us${status ? ` (HTTP ${status})` : ''} — ask the partner for access, or use the renderer.`,
      tone: 'blocked',
    };
  }

  const unclaimed = listing.claimState === 'claimable';
  const submit = unclaimed ? ' Then claim the listing to submit it.' : '';

  // 3. a failing axis, named with the first failing check so the work is one sentence. This is a
  //    *measured* failure, so it outranks an incomplete grade on another axis: `scoreAxis` reports a
  //    failed check beside an unanswered one as `degraded`, and reading only `unhealthy` here let a
  //    broken link hide behind an unrelated axis that could not be measured.
  for (const score of [allowed, content]) {
    if (!score || score.status === 'blocked') continue;
    const failed = score.checks.find((check) => check.ok === false && check.inapplicable !== true);
    if (!failed) continue;
    // Label keeps its meaning: an unhealthy axis needs fixing, a degraded one is polish. What
    // changed is the ordering — either is a measured finding and outranks an axis that could not be
    // measured at all.
    const label =
      score.status === 'unhealthy'
        ? score.axis === 'allowed'
          ? 'Needs fixing'
          : 'Copy wrong'
        : 'Polish';
    const images = failed.evidence?.images;
    const minimum = failed.evidence?.logoMinPx;
    const missingLogo = failed.id === 'allowed.asset-spec' && Array.isArray(images) &&
      images.length === 0 && typeof minimum === 'number';
    return {
      stage: 'fix',
      label,
      action: (missingLogo ? `Add a logo that meets the ${minimum}px minimum.` : `${failed.id}: ${failed.detail}`) + submit,
      tone: 'action',
    };
  }

  // 3b. an axis reports a non-healthy status but carries no failing row (synthetic health, or a
  //     score assembled by a caller). Say so about the axis rather than claiming nothing is wrong.
  const unlabelled = [allowed, content].find(
    (score) => score && score.status !== 'blocked' && score.status !== 'unknown' && score.status !== 'healthy',
  );
  if (unlabelled) {
    return {
      stage: 'fix',
      label: unlabelled.status === 'unhealthy' ? 'Needs fixing' : 'Polish',
      action:
        unlabelled.status === 'unhealthy'
          ? `${unlabelled.axis} is failing — open the listing to see which check.${submit}`
          : `${unlabelled.axis} is degraded — review the checks.${submit}`,
      tone: 'action',
    };
  }

  // 4. an axis the grade refused to score: a rule it depends on was never answered. Every sentence
  //    below assumes a full grade — "nothing is broken", "the page checks out", "nothing to do" — and
  //    each of them then claims a pass over evidence the check declined to give. Measured: a page
  //    with three outbound links checked at `--check-links 2` reads `content: unknown`, and the same
  //    listing answered "Nothing is broken." (unclaimed), "The page checks out — apply…" (verified)
  //    and "Nothing to do." (live).
  const incomplete = [allowed, content].find((axisScore) => axisScore?.status === 'unknown');
  if (incomplete) {
    const missing = incomplete.checks.find((row) => row.ok === null && row.inapplicable !== true);
    return {
      stage: 'unmeasured',
      label: 'Incomplete',
      action: missing
        ? `The ${incomplete.axis} grade is incomplete — ${missing.id}: ${missing.detail.replace(/\.$/, '')}. Re-check with the evidence that rule needs.`
        : `The ${incomplete.axis} grade is incomplete: no check on that axis could be measured. Re-check the page.`,
      tone: 'action',
    };
  }

  // 5. with the partner, or out of the program: a perfect page cannot move either, and telling the
  //    reader "nothing to do" about a rejection is worse than saying nothing at all
  const lifecycle = WAITING[listing.status] ?? OUT_OF_PROGRAM[listing.status];
  if (lifecycle) return { ...lifecycle };

  // 6. nothing wrong, nobody has claimed it: that is the step, and it is cheap
  if (unclaimed) {
    return {
      stage: 'claim',
      label: 'Unclaimed',
      action: 'Nothing is broken. Claim this listing so a future change can be corrected here.',
      tone: 'action',
    };
  }

  // 7. checked and sound, but never submitted: the page is not the work, the application is
  const notSubmitted = NOT_SUBMITTED[listing.status];
  if (notSubmitted) return { ...notSubmitted };

  // 8. something moved since the previous check — a liveness change outranks cosmetics
  const counts = drift?.counts;
  if (counts && (counts.liveness ?? 0) + (counts.material ?? 0) > 0) {
    const parts = [
      counts.liveness ? `${counts.liveness} liveness` : null,
      counts.material ? `${counts.material} material` : null,
    ].filter(Boolean);
    return {
      stage: 'moved',
      label: 'Moved',
      action: `Review the drift: ${parts.join(' and ')} change${(counts.liveness ?? 0) + (counts.material ?? 0) === 1 ? '' : 's'} since the last check.`,
      tone: 'action',
    };
  }

  // 9. a stale grade is a guess; say so rather than show a number that has expired
  const ageDays = (now.getTime() - checkedAt) / 86_400_000;
  if (ageDays > freshnessDays) {
    return {
      stage: 'stale',
      label: 'Stale',
      action: `Last checked ${Math.floor(ageDays)} days ago — re-check before trusting this grade.`,
      tone: 'action',
    };
  }

  // 10. degraded: fine, but there is a smaller thing worth doing
  const degraded = [allowed, content].find((score) => score?.status === 'degraded');
  if (degraded) {
    const softest = degraded.checks.find((check) => check.ok === false);
    return {
      stage: 'fix',
      label: 'Polish',
      action: softest ? `${softest.id}: ${softest.detail}` : `${degraded.axis} is degraded — review the checks.`,
      tone: 'action',
    };
  }

  return { stage: 'live', label: 'Live', action: 'Nothing to do.', tone: 'ok' };
}

/** A one-line count of the table, in the order a person triages it. */
export function summariseSteps(steps: NextStep[]): { action: number; blocked: number; wait: number; ok: number } {
  const summary = { action: 0, blocked: 0, wait: 0, ok: 0 };
  for (const step of steps) summary[step.tone] += 1;
  return summary;
}
