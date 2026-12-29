/** Identity fields from a single structured listing record, supplied by a trusted adapter. */
export interface ListingIdentity {
  repository?: string;
  server?: string;
  endpoint?: string;
}
export type IdentityAnchor = keyof ListingIdentity;
export interface ReconciliationInput {
  expected: ListingIdentity;
  url: string;
  outcome: 'found' | 'not_found' | 'blocked' | 'unreachable';
  record?: ListingIdentity;
  /** The caller resolves workspace access first. */
  trackedUrls?: readonly string[];
}
export interface ReconciliationResult {
  status: 'confirmed' | 'ambiguous' | 'no_match' | 'tracked' | 'blocked' | 'unreachable';
  matched: IdentityAnchor[];
  conflicts: IdentityAnchor[];
}

const anchors = ['repository', 'server', 'endpoint'] as const;

function https(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !/^https:\/\/[^/\\?#@\s]+(?:[/?#]|$)/i.test(value)
    || /[\s\\\u0000-\u001f\u007f]/.test(value)) return;
  const parsed = URL.parse(value);
  if (parsed && !parsed.username && !parsed.password) return parsed;
}

function canonical(key: IdentityAnchor, value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  if (key === 'server') {
    // A reverse-DNS namespace and a server identifier. A bare display name is insufficient.
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[a-z0-9_.-]+$/i.test(value) ? value : undefined;
  }
  const url = https(value);
  if (!url || /[?#]/.test(value)) return;
  if (key === 'repository') {
    if (url.pathname.split('/').filter(Boolean).length < 2) return;
    return url.href.replace(/\/$/, '');
  }
  return url.href;
}

/**
 * Reconcile one URL within one authorized workspace. Never infer identity from
 * mentions, display names, a provider verdict or confidence. No network or storage.
 */
export function reconcileListing(input: ReconciliationInput): ReconciliationResult {
  const page = https(input?.url);
  if (!page) throw new TypeError('Expected a public HTTPS listing URL');
  const { expected, record, outcome, trackedUrls = [] } = input;
  if (!Array.isArray(trackedUrls)) throw new TypeError('Expected a list of tracked URLs');
  const trusted = new Map<IdentityAnchor, string>();
  for (const key of anchors) {
    if (expected?.[key] === undefined) continue;
    const value = canonical(key, expected[key]);
    if (!value) throw new TypeError('Invalid expected identity');
    trusted.set(key, value);
  }
  if (!trusted.size) throw new TypeError('Expected at least one identity anchor');
  const matched: IdentityAnchor[] = [];
  const conflicts: IdentityAnchor[] = [];
  const result = (status: ReconciliationResult['status']) => ({ status, matched, conflicts });
  if (trackedUrls.some(url => https(url)?.href === page.href)) return result('tracked');
  if (outcome === 'blocked' || outcome === 'unreachable') return result(outcome);
  if (outcome === 'not_found') return result('no_match');
  if (outcome !== 'found') throw new TypeError('Invalid discovery outcome');
  for (const [key, value] of trusted) {
    if (record?.[key] === undefined) continue;
    if (canonical(key, record[key]) === value) matched.push(key);
    else conflicts.push(key);
  }
  return result(matched.length && !conflicts.length ? 'confirmed' : 'ambiguous');
}
