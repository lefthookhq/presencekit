import type { FetchMode } from './types.js';

export interface PolitenessOptions {
  /** One request per host per second by default. */
  minIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface HostRequestRecord {
  host: string;
  at: number;
  waitedMs: number;
}

/**
 * Politeness is a feature, not a footnote: one request per host per second.
 *
 * The limiter is clock-injectable so the policy is testable without sleeping
 * in tests and so a host can supply a shared clock across processes later.
 */
export class HostRateLimiter {
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly lastAt = new Map<string, number>();
  private readonly log: HostRequestRecord[] = [];

  constructor(options: PolitenessOptions = {}) {
    this.minIntervalMs = options.minIntervalMs ?? 1000;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async acquire(target: string): Promise<number> {
    const host = hostOf(target);
    const last = this.lastAt.get(host);
    let waitedMs = 0;
    if (last !== undefined) {
      const elapsed = this.now() - last;
      const gap = this.minIntervalMs - elapsed;
      if (gap > 0) {
        waitedMs = gap;
        await this.sleep(gap);
      }
    }
    const at = this.now();
    this.lastAt.set(host, at);
    this.log.push({ host, at, waitedMs });
    return waitedMs;
  }

  /** Record a request that already happened (e.g. after a 429 back-off). */
  note(hostUrl: string): void {
    this.lastAt.set(hostOf(hostUrl), this.now());
  }

  history(): HostRequestRecord[] {
    return [...this.log];
  }
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

/** Parse `Retry-After` as seconds or an HTTP date. Falls back to a sane default. */
export function parseRetryAfter(value: string | undefined | null, fallbackMs = 5000): number {
  if (!value) return fallbackMs;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 300_000);
  const date = Date.parse(trimmed);
  if (!Number.isNaN(date)) {
    const delta = date - Date.now();
    if (delta > 0) return Math.min(delta, 300_000);
    return fallbackMs;
  }
  return fallbackMs;
}

/** The fetch policy is an explicit, auditable flag rather than a crawler fork. */
export interface FetchPolicy {
  mode: FetchMode;
  respectRobots: boolean;
  minIntervalMs: number;
  maxAttempts: number;
  userAgent: string;
}

export function fetchPolicy(mode: FetchMode, overrides: Partial<FetchPolicy> = {}): FetchPolicy {
  return {
    mode,
    // `own-listing` means we are the publisher/adopter: robots throttles do not
    // apply. Politeness and rate limits still do.
    respectRobots: mode === 'third-party',
    minIntervalMs: overrides.minIntervalMs ?? 1000,
    maxAttempts: overrides.maxAttempts ?? 3,
    userAgent:
      overrides.userAgent ??
      'presencekit/0.0.0 (+https://presencekit.dev; polite; one request per host per second)',
  };
}
