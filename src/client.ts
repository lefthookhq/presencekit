import type { DriftChange, HealthAxis, HealthStatus } from './core/types.js';

export type { DriftChange, HealthAxis, HealthStatus };
export const axes = ['allowed', 'content', 'performance'] as const;
export type Reading = { status: HealthStatus; score: number | null };
export interface ListingView {
  id: string;
  url: string;
  name: string | null;
  lastCheckedAt: string | null;
  axes: Record<HealthAxis, Reading>;
  changes: number | null;
}

/** Auth and owner resolution belong to the host. A read-only host omits commands. */
export interface PresenceClient {
  list(): Promise<ListingView[]>;
  importUrl?(url: string): Promise<void>;
  recheck?(id: string): Promise<void>;
  diff?(id: string): Promise<DriftChange[] | null>;
}

export class PresenceError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'PresenceError';
  }
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid PresenceKit response.');
  return input as Record<string, unknown>;
}

function reading(input: unknown): Reading {
  if (input == null) return { status: 'unknown', score: null };
  const { status, score } = record(input);
  if (status === 'unknown' || status === 'blocked') return { status, score: null };
  if ((status !== 'healthy' && status !== 'degraded' && status !== 'unhealthy') ||
      typeof score !== 'number' || !Number.isFinite(score)) throw Error('Invalid health reading.');
  return { status, score };
}

function listing(input: unknown): ListingView {
  const row = record(input);
  const { id, url, name, lastCheckedAt, drift } = row;
  if (typeof id !== 'string' || !id || typeof url !== 'string' || !/^https?:\/\//i.test(url))
    throw Error('Invalid listing.');
  const values = row.axes;
  const read = (key: HealthAxis) => reading(Array.isArray(values)
    ? values.find(item => record(item).axis === key) : record(values)[key]);
  let changes: number | null = null;
  if (drift != null) {
    const summary = record(drift);
    const counts = record(summary.counts ?? summary);
    changes = typeof summary.changes === 'number' ? summary.changes :
      ['liveness', 'policy', 'material', 'cosmetic'].reduce((sum, key) => {
        const n = counts[key] ?? 0;
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw Error('Invalid change count.');
        return sum + n;
      }, 0);
    if (!Number.isSafeInteger(changes) || changes < 0) throw Error('Invalid change count.');
  }
  return { id, url, name: typeof name === 'string' ? name : null,
    lastCheckedAt: typeof lastCheckedAt === 'string' ? lastCheckedAt : null, changes,
    axes: { allowed: read('allowed'), content: read('content'), performance: read('performance') } };
}

/** Supply the host's authorized fetch. No cookies, keys or global clients are constructed here. */
export function createPresenceClient({
  api = 'standalone', baseUrl = api === 'standalone' ? '/api' : '/api/presence',
  transport = globalThis.fetch,
}: { api?: 'standalone' | 'seanstack'; baseUrl?: string; transport?: typeof fetch } = {}): PresenceClient {
  async function request(path: string, method = 'GET', body?: object) {
    const response = await transport(baseUrl.replace(/\/+$/, '') + path, {
      method, cache: 'no-store', redirect: 'error',
      ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const messages: Record<number, string> = { 400: 'Check the listing URL.', 401: 'Sign in again.',
        403: 'You do not have access.', 404: 'Listing not found.', 409: 'Another account tracks this listing.' };
      throw new PresenceError(response.status, messages[response.status] ?? 'Could not reach PresenceKit. Retry shortly.');
    }
    return response;
  }
  function path(id: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('Invalid listing identifier.');
    return '/listings/' + id;
  }
  return {
    async list() {
      const { listings } = record(await (await request('/listings')).json());
      if (!Array.isArray(listings)) throw Error('Expected a list of listings.');
      return listings.map(listing);
    },
    async importUrl(url) { await request(api === 'standalone' ? '/listings' : '/import', 'POST', { url }); },
    async recheck(id) { await request(path(id) + '/check', 'POST'); },
    async diff(id) {
      const { diff } = record(await (await request(path(id) + '/diff')).json());
      if (diff === null) return null;
      const { changes } = record(diff);
      if (!Array.isArray(changes)) throw Error('Invalid change report.');
      return changes.map(item => {
        const { field, before, after, note, severity, kind } = record(item);
        if (typeof field !== 'string' || typeof note !== 'string' ||
            (before !== null && typeof before !== 'string') || (after !== null && typeof after !== 'string') ||
            (kind !== 'added' && kind !== 'removed' && kind !== 'changed') ||
            (severity !== 'material' && severity !== 'policy' && severity !== 'cosmetic' && severity !== 'liveness'))
          throw Error('Invalid field change.');
        return { field, before, after, note, severity, kind };
      });
    },
  };
}
