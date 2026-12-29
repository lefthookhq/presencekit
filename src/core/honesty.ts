import type { CheckReason, HealthAxis, HealthCheck, HealthScore } from './types.js';

/**
 * The honesty layer for the health model.
 *
 * The kernel's fourth deploy bar is "no check is a fake pass". A check that does not apply reports
 * `ok: null` and is excluded from the score — never counted as a pass. That rule is only worth
 * stating if it is enforced, so it is enforced in three places:
 *
 *   1. the compiler — `check()` in `health.ts` accepts a boolean only; a `null` goes through
 *      `unjudged()`, which requires a reason from the closed vocabulary;
 *   2. `scoreAxis()` — the single funnel every score passes through — throws when a check is
 *      `ok: null` without a reason, when an applicable check carries one, when a reason disagrees
 *      with the `inapplicable` boolean, when an axis has no checks at all, or when a check is filed
 *      under the wrong axis;
 *   3. `pnpm proof:honest` — runs the whole matrix of listing types and page states, audits every
 *      emitted row, and requires every reason in the vocabulary to be produced by a real state and
 *      documented in `docs/honesty.md`.
 *
 * Enforcing at `scoreAxis` rather than only in a test is deliberate: the failure mode this guards
 * against is a *future* check that quietly returns `ok: null` because its input was missing. A test
 * on today's checks cannot see that; the funnel can.
 */

/**
 * The two families of reason, and the only place the distinction is decided.
 *
 * An `inapplicable` row may sit on a healthy axis: nothing was asked of it. An `unmeasured` row may
 * not: the rule applies, this check could not answer it, and an axis graded over a partial read is
 * `unknown`, not `healthy`. `HealthCheck.inapplicable` is derived from this map, so a producer
 * cannot set a boolean that contradicts the reason it gave.
 */
export const REASON_FAMILY: Record<CheckReason, 'inapplicable' | 'unmeasured'> = {
  'access-refused': 'inapplicable',
  'no-program-rules': 'inapplicable',
  'no-copy-rule': 'inapplicable',
  'unclaimable-surface': 'inapplicable',
  'no-canonical': 'inapplicable',
  'links-not-enabled': 'inapplicable',
  'no-approved-copy': 'inapplicable',
  'no-performance-provider': 'inapplicable',
  'no-document': 'inapplicable',
  'error-page': 'inapplicable',
  'unsupported-format': 'inapplicable',
  'no-asset-rule': 'inapplicable',
  'no-image-probe': 'inapplicable',
  'no-outbound-links': 'inapplicable',
  'identity-unconfirmed': 'inapplicable',
  'link-sample': 'unmeasured',
  'links-unreadable': 'unmeasured',
  'links-uncheckable': 'unmeasured',
  'image-sample': 'unmeasured',
  'images-unreadable': 'unmeasured',
  'copy-rule-unreadable': 'unmeasured',
  'policy-unanswered': 'unmeasured',
  'rules-unmeasured': 'unmeasured',
};

/** What each reason means, in the terms a reviewer needs: when it fires, and what would unmute it. */
export const INAPPLICABLE_REASONS: Record<CheckReason, string> = {
  'access-refused':
    'We were refused (401/403/451): the surface exists but its content was never readable from here, so there is nothing to grade.',
  'no-program-rules':
    'The surface has no known submission rules, so there is no prohibited-claim list to test the copy against. Unknown is not a pass.',
  'no-copy-rule':
    'This surface declares no submission description (reviewer-written, or a shape we do not know), so any length rule would be invented.',
  'unclaimable-surface':
    'The surface cannot be claimed by the vendor: edits there are influence, never ownership, so claim hygiene does not apply.',
  'no-canonical':
    'The page carries no <link rel="canonical">, so there is no canonical to compare with the pin.',
  'links-not-enabled':
    'No LinkChecker and link budget were configured. Resolving outbound links is real requests to hosts you may not own, so it is opt-in.',
  'no-approved-copy':
    'No approved fact master is available for this owner, so there is no approved wording to compare the page against.',
  'no-performance-provider':
    'No PerformanceProvider is wired, so referral traffic is unknown. It can never be read as unhealthy.',
  'no-document':
    'The response carried no representation (204/205), so there is no document to grade — even when bytes arrived.',
  'error-page':
    'The page did not answer (a non-2xx status): its body is an error page, and an error page is not the listing.',
  'unsupported-format':
    'The body is a non-HTML document this build cannot distil (a PDF, a CSV, an image), so no extracted fact exists to grade.',
  'no-asset-rule':
    'This surface declares no logo minimum, so there is no asset spec to fail — a broken or missing image is evidence, never a rule violation.',
  'no-image-probe':
    'No ImageProbe was configured, so no image was ever read. Reading images is opt-in; the spec stays unverified rather than passing on a tag.',
  'no-outbound-links':
    'The link checker ran and nothing was outbound: every link on the page is the page itself, so there is nothing to resolve.',
  'identity-unconfirmed':
    'The document is not this listing (an unrelated profile or a generic shell), so its facts answer nothing about this listing.',
  'link-sample':
    'A link budget left outbound links unread. A sample that read clean cannot answer "no dead links", which is a claim about every link.',
  'links-unreadable':
    'The link check was refused (robots.txt), hit an access wall, or failed outright: nothing was read, so nothing is broken.',
  'links-uncheckable':
    'Every outbound link uses a scheme the HTTP checker cannot resolve (ftp:, sftp:, file:), so no link was requested.',
  'image-sample':
    'An image budget left assets unread: an unread image could be the one the program would take, so the spec is neither confirmed nor failed.',
  'images-unreadable':
    'No image asset could be read (robots.txt, an access wall, a transport failure, an unmeasurable format): no pixel was seen.',
  'copy-rule-unreadable':
    'The surface declared description lengths this build cannot read as a floor/ceiling pair, so the rule is named rather than invented.',
  'policy-unanswered':
    'The host identity policy could not answer whether the page is this listing, so no fact it read may be graded.',
  'rules-unmeasured':
    'The submission rules were not graded at all (no document, a non-HTML body, or a page that is not this listing), so the axis carries no score.',
};

export function isInapplicableReason(value: unknown): value is CheckReason {
  return typeof value === 'string' && Object.hasOwn(INAPPLICABLE_REASONS, value);
}

export const REASON_KEYS = Object.keys(INAPPLICABLE_REASONS) as CheckReason[];

/** Reasons that may sit on a healthy axis (the rule does not apply). */
export const INAPPLICABLE_KEYS = REASON_KEYS.filter((reason) => REASON_FAMILY[reason] === 'inapplicable');

/** Reasons that make an axis `unknown` (the rule applies and this check could not answer it). */
export const UNMEASURED_KEYS = REASON_KEYS.filter((reason) => REASON_FAMILY[reason] === 'unmeasured');

/** Everything wrong with one check, framed as a sentence a reviewer can act on. */
export function checkProblems(check: HealthCheck, expectedAxis?: HealthAxis): string[] {
  const problems: string[] = [];
  const id = typeof check.id === 'string' && check.id ? check.id : '<check with no id>';

  if (expectedAxis && check.axis !== expectedAxis) {
    problems.push(`${id}: filed under axis "${String(check.axis)}" but scored on "${expectedAxis}"`);
  }
  if (typeof check.weight !== 'number' || !Number.isFinite(check.weight) || check.weight < 0) {
    problems.push(`${id}: weight ${String(check.weight)} is not a finite non-negative number`);
  }
  if (typeof check.detail !== 'string' || check.detail.trim() === '') {
    problems.push(`${id}: detail is empty — a check must say what it measured, or why it did not`);
  }

  if (check.ok === null) {
    if (check.reason === undefined) {
      problems.push(
        `${id}: ok: null without a reason — a check that was not judged must name why (one of ${REASON_KEYS.join(', ')})`,
      );
    } else if (!isInapplicableReason(check.reason)) {
      problems.push(`${id}: unknown reason "${String(check.reason)}" (see docs/honesty.md)`);
    } else {
      // The boolean a consumer reads must agree with the family the reason declares: an
      // `inapplicable` reason leaves the axis gradable, an `unmeasured` one does not.
      const shouldBeInapplicable = REASON_FAMILY[check.reason] === 'inapplicable';
      if (shouldBeInapplicable && check.inapplicable !== true) {
        problems.push(`${id}: reason "${check.reason}" is inapplicable but the row is not marked inapplicable`);
      }
      if (!shouldBeInapplicable && check.inapplicable === true) {
        problems.push(`${id}: reason "${check.reason}" is unmeasured but the row claims inapplicable`);
      }
      if (check.blocked === true && check.axis !== 'content' && check.axis !== 'allowed') {
        problems.push(`${id}: blocked is only meaningful on the allowed/content axes`);
      }
    }
  } else if (check.ok === true || check.ok === false) {
    if (check.reason !== undefined) {
      problems.push(`${id}: an applicable check (ok: ${String(check.ok)}) must not carry a reason`);
    }
    if (check.inapplicable === true) {
      problems.push(`${id}: an applicable check (ok: ${String(check.ok)}) must not be marked inapplicable`);
    }
  } else {
    problems.push(`${id}: ok must be true, false or null — got ${String(check.ok)}`);
  }
  return problems;
}

/** Throws when a set of checks cannot honestly be scored. Called by `scoreAxis`. */
export function assertHonestChecks(axis: HealthAxis, checks: HealthCheck[]): void {
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new Error(`scoreAxis(${axis}): no checks. An axis with nothing to say must report unknown by way of a check that says why, not an empty list.`);
  }
  const problems = checks.flatMap((check) => checkProblems(check, axis));
  const seen = new Set<string>();
  for (const check of checks) {
    if (seen.has(check.id)) problems.push(`${check.id}: duplicate check id on the ${axis} axis`);
    seen.add(check.id);
  }
  if (problems.length > 0) {
    throw new Error(`scoreAxis(${axis}): refusing to score dishonest checks:\n  ${problems.join('\n  ')}`);
  }
}

export interface ReasonCount {
  count: number;
  axes: HealthAxis[];
  checks: string[];
}

export interface HonestyReport {
  ok: boolean;
  problems: string[];
  rows: number;
  checks: number;
  applicable: number;
  /** Checks reporting `ok: null` — each must carry a reason from the vocabulary. */
  inapplicable: number;
  /** Of those, rows whose reason says the check applied but could not answer (axis `unknown`). */
  unmeasured: number;
  /** `weight: 0` checks are informational; they can never move a score. */
  informational: number;
  byReason: Partial<Record<CheckReason, ReasonCount>>;
}

const AXES: HealthAxis[] = ['allowed', 'content', 'performance'];

/**
 * The status a score *must* report for its arithmetic — the rule `scoreAxis` implements, stated once
 * more here so the audit checks the machine rather than trusting it. A `score >= 90` axis with an
 * unmeasured row is `unknown`, not `healthy`: a partial read is not a pass.
 */
function expectedStatus(
  computed: number | null,
  blocked: boolean,
  unmeasured: number,
): { status: HealthScore['status']; score: number | null } {
  if (blocked) return { status: 'blocked', score: null };
  if (computed === null) return { status: 'unknown', score: null };
  if (computed >= 90) return unmeasured > 0 ? { status: 'unknown', score: null } : { status: 'healthy', score: computed };
  if (computed >= 60) return { status: 'degraded', score: computed };
  return { status: 'unhealthy', score: computed };
}

/** Audit one score: shape, vocabulary, and the arithmetic that produced it. */
export function auditScore(score: HealthScore): { problems: string[]; byReason: Partial<Record<CheckReason, ReasonCount>> } {
  const problems: string[] = [];
  if (!AXES.includes(score.axis)) problems.push(`score for unknown axis "${String(score.axis)}"`);
  if (!Array.isArray(score.checks) || score.checks.length === 0) {
    problems.push(`${score.axis}: no checks — an empty axis cannot honestly report unknown`);
    return { problems, byReason: {} };
  }

  problems.push(...score.checks.flatMap((check) => checkProblems(check, score.axis)));

  const applicable = score.checks.filter((check) => check.ok !== null);
  const totalWeight = applicable.reduce((sum, check) => sum + check.weight, 0);
  const passedWeight = applicable.filter((check) => check.ok === true).reduce((sum, check) => sum + check.weight, 0);
  const blocked = score.checks.some((check) => check.blocked === true);
  const unmeasured = score.checks.filter((check) => check.ok === null && check.inapplicable !== true).length;
  const computed = totalWeight === 0 ? null : Math.round((passedWeight / totalWeight) * 100);

  // An inapplicable check contributes nothing: neither its weight nor its opinion.
  const expected = expectedStatus(computed, blocked, unmeasured);
  if (score.status !== expected.status) {
    problems.push(
      `${score.axis}: status "${String(score.status)}" disagrees with its checks (score ${String(computed)}, blocked ${String(blocked)}, unmeasured ${unmeasured} → "${expected.status}")`,
    );
  }
  if (score.score !== expected.score) {
    problems.push(
      `${score.axis}: score ${String(score.score)} disagrees with its checks (applicable weight ${totalWeight}, passed ${passedWeight} → ${String(computed)}; a ${expected.status} axis reports ${String(expected.score)})`,
    );
  }
  if (score.score !== null && (score.score < 0 || score.score > 100 || !Number.isInteger(score.score))) {
    problems.push(`${score.axis}: score ${String(score.score)} is not an integer in 0..100`);
  }

  const byReason: Partial<Record<CheckReason, ReasonCount>> = {};
  for (const check of score.checks) {
    if (check.ok !== null || !isInapplicableReason(check.reason)) continue;
    const entry = (byReason[check.reason] ??= { count: 0, axes: [], checks: [] });
    entry.count += 1;
    if (!entry.axes.includes(score.axis)) entry.axes.push(score.axis);
    entry.checks.push(check.id);
  }
  return { problems, byReason };
}

/** Audit a whole health result: three axes exactly once, each honest, arithmetic intact. */
export function auditHealth(scores: HealthScore[]): HonestyReport {
  const problems: string[] = [];
  const report: HonestyReport = {
    ok: false,
    problems,
    rows: scores.length,
    checks: 0,
    applicable: 0,
    inapplicable: 0,
    unmeasured: 0,
    informational: 0,
    byReason: {},
  };

  for (const axis of AXES) {
    const count = scores.filter((score) => score.axis === axis).length;
    if (count !== 1) problems.push(`${axis}: expected exactly one score row, found ${count}`);
  }
  if (scores.length !== AXES.length) problems.push(`expected ${AXES.length} rows (one per axis), found ${scores.length}`);

  for (const score of scores) {
    const audit = auditScore(score);
    problems.push(...audit.problems);
    for (const check of score.checks ?? []) {
      report.checks += 1;
      if (check.ok === null) {
        report.inapplicable += 1;
        if (check.inapplicable !== true) report.unmeasured += 1;
      } else {
        report.applicable += 1;
      }
      if (check.weight === 0) report.informational += 1;
    }
    for (const [reason, count] of Object.entries(audit.byReason) as [CheckReason, ReasonCount][]) {
      const entry = (report.byReason[reason] ??= { count: 0, axes: [], checks: [] });
      entry.count += count.count;
      for (const axis of count.axes) if (!entry.axes.includes(axis)) entry.axes.push(axis);
      entry.checks.push(...count.checks);
    }
  }

  report.ok = problems.length === 0;
  return report;
}
