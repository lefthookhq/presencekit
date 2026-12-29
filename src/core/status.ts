import type { ListingStatus } from './types.js';

/**
 * target → verified → applied → in_review → live → rejected|declined → lapsed
 *
 * Invariants:
 * - you cannot reach `applied` without first being `verified`
 * - `live` is reachable only from `in_review`
 * - `lapsed` is reachable from any settled state (live, rejected, declined), and re-verifies
 * - terminal states do not silently re-enter; a re-open must go through `verified`
 */
export const ALLOWED_TRANSITIONS: Record<ListingStatus, ListingStatus[]> = {
  target: ['verified', 'lapsed'],
  verified: ['applied', 'lapsed', 'target'],
  applied: ['in_review', 'rejected', 'declined', 'lapsed'],
  in_review: ['live', 'rejected', 'declined', 'lapsed'],
  live: ['lapsed', 'in_review'],
  rejected: ['lapsed', 'verified'],
  declined: ['lapsed', 'verified'],
  lapsed: ['verified'],
};

export const TERMINAL_STATUSES: ListingStatus[] = ['rejected', 'declined', 'lapsed'];

/**
 * Every status the machine knows, derived from the transition table so the two cannot disagree.
 * A caller (a route, a host) can validate an untrusted string against this without re-declaring
 * the vocabulary — the table is the single source, not a copy of it.
 */
export const LISTING_STATUSES = Object.keys(ALLOWED_TRANSITIONS) as ListingStatus[];

export function isListingStatus(value: unknown): value is ListingStatus {
  return typeof value === 'string' && (LISTING_STATUSES as string[]).includes(value);
}

export interface TransitionResult {
  ok: boolean;
  from: ListingStatus;
  to: ListingStatus;
  reason: string;
}

export function canTransition(from: ListingStatus, to: ListingStatus): TransitionResult {
  if (from === to) {
    return { ok: false, from, to, reason: `already ${to}` };
  }
  const allowed = ALLOWED_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    return {
      ok: false,
      from,
      to,
      reason: `illegal transition ${from} → ${to}; allowed: ${allowed.join(', ') || 'none'}`,
    };
  }
  return { ok: true, from, to, reason: `${from} → ${to}` };
}

export function assertTransition(from: ListingStatus, to: ListingStatus): void {
  const result = canTransition(from, to);
  if (!result.ok) throw new Error(result.reason);
}
