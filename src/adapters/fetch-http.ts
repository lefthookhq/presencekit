import { HostRateLimiter, hostOf, parseRetryAfter } from '../core/politeness.js';
import { decodePage } from '../core/charset.js';
import { parseRobotsTxt, robotsAllows, robotsRulesFor, type RobotsRules } from '../core/robots.js';
import type { Fetcher, FetchRequest, FetchResponse } from '../core/types.js';

export interface RobotsEntry {
  rules: RobotsRules;
  fetchedAt: number;
  /** Set when the file could not be read as permission at all (5xx/429) — the refusal sentence. */
  refusal?: string;
}

export interface HttpFetcherOptions {
  userAgent?: string;
  minIntervalMs?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  /** Honour robots.txt for `third-party` mode. Own listings bypass it. */
  respectRobots?: boolean;
  limiter?: HostRateLimiter;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  onRequest?: (record: {
    /** The URL the caller asked for. */
    url: string;
    /** The URL that answered — the last hop of the chain (equal to `url` when there was none). */
    finalUrl: string;
    status: number;
    attempts: number;
    waitedMs: number;
    durationMs: number;
  }) => void;
}

const ROBOTS_TTL_MS = 60 * 60 * 1000;

/**
 * How many hops a redirect chain may take. Five is the browser default and enough for the shapes
 * this kernel meets in the wild (`http`→`https`, `www`, locale, trailing slash, `/partners`→`/partners/`).
 */
export const MAX_REDIRECTS = 5;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** A refusal because of policy (robots), not transport: retrying it would be a bug. */
export class RobotsRefusalError extends Error {
  override readonly name = 'RobotsRefusalError';
}

/**
 * A redirect chain that cannot be walked (loop, unparseable `Location`, more than `MAX_REDIRECTS`).
 * Named so the caller gets a sentence instead of undici's "redirect count exceeded", and so the
 * retry loop does not hammer a chain that will fail the same way three times.
 */
export class RedirectError extends Error {
  override readonly name = 'RedirectError';
}

/**
 * The only adapter allowed to touch the network.
 *
 * Politeness is a feature: one request per host per second, obey `Retry-After`
 * on 429, bounded retries, and robots.txt honoured in `third-party` mode.
 */
export class HttpFetcher implements Fetcher {
  private readonly options: HttpFetcherOptions;
  private readonly limiter: HostRateLimiter;
  private readonly robots = new Map<string, RobotsEntry>();
  private readonly userAgent: string;
  private readonly productToken = 'presencekit';
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpFetcherOptions = {}) {
    this.options = options;
    this.userAgent =
      options.userAgent ?? 'presencekit (+https://presencekit.dev; polite; 1 req/host/second)';
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.limiter =
      options.limiter ??
      new HostRateLimiter({ minIntervalMs: options.minIntervalMs ?? 1000, sleep: this.sleep });
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('HttpFetcher needs a fetch implementation (Node >= 22 provides one)');
    }
  }

  async fetch(request: FetchRequest): Promise<FetchResponse> {
    const mode = request.mode;
    const respectRobots = this.options.respectRobots ?? mode === 'third-party';

    const maxAttempts = Math.max(1, this.options.maxAttempts ?? 3);
    const timeoutMs = request.timeoutMs ?? this.options.timeoutMs ?? 20_000;
    const startedAt = Date.now();

    // The chain is walked hop by hop, not by `redirect: 'follow'`: robots.txt has to be read
    // for the URL that is actually fetched, and a 302 is a suggestion to fetch *that* URL.
    // Retries live inside the walk, per hop: retrying the *fetch* re-requested every hop before
    // the one that failed (measured — a two-hop chain refetched both hops for one 503 at the end).
    const walk = await this.walk(request.url, respectRobots, timeoutMs, maxAttempts, request.headers);
    const response = walk.response;
    const durationMs = Date.now() - startedAt;
    // The bytes are read once and decoded in the charset the page declares. `response.text()`
    // is UTF-8 unconditionally, so a `charset=windows-1252` page (or one that only says
    // `<meta charset>`), arrived as U+FFFD and the mojibake became the stored facts.
    const raw = new Uint8Array(await response.arrayBuffer());
    // An asset is returned as the bytes that arrived: decoding a PNG as text is meaningless, and
    // its "charset" is not a charset. A page keeps the decode-it-the-way-it-declares-it path.
    const asBytes = request.responseType === 'bytes';
    const decoded = asBytes
      ? { text: '', charset: null as string | null }
      : decodePage(raw, response.headers.get('content-type'));
    const body = decoded.text;
    this.options.onRequest?.({
      url: request.url,
      finalUrl: walk.finalUrl,
      status: response.status,
      attempts: walk.attempts,
      waitedMs: walk.waitedMs,
      durationMs,
    });

    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    return {
      url: request.url,
      finalUrl: response.url || walk.finalUrl,
      status: response.status,
      headers,
      body,
      ...(asBytes ? { bodyBytes: raw } : {}),
      bytes: raw.byteLength,
      charset: decoded.charset ?? undefined,
      fetchedAt: (this.options.now?.() ?? new Date()).toISOString(),
      durationMs,
      redirects: walk.chain,
      attempts: walk.attempts,
      userAgent: this.userAgent,
    };
  }

  /**
   * Follow the redirect chain one hop at a time, checking robots.txt **before each hop**.
   *
   * `redirect: 'follow'` was measured fetching what a site's own robots.txt disallows: an allowed
   * `/go` answered `302 → /private/secret`, and the disallowed page was fetched and imported; a
   * cross-origin hop never even asked the destination host for its robots.txt. The rule is the one
   * a crawler keeps: every URL that gets a request is a URL whose origin's robots.txt was read
   * first, and that includes every hop.
   *
   * Each hop retries **itself** (see `hop`), never the chain: a `503` at the end of a two-hop
   * chain used to re-request the two hops before it, because the retry wrapped the whole walk.
   */
  private async walk(
    startUrl: string,
    respectRobots: boolean,
    timeoutMs: number,
    maxAttempts: number,
    headers?: Record<string, string>,
  ): Promise<{ response: Awaited<ReturnType<typeof fetch>>; finalUrl: string; chain: string[]; waitedMs: number; attempts: number }> {
    let current = startUrl;
    const chain: string[] = [];
    const visited = new Set<string>([current]);
    let waitedMs = 0;
    let attempts = 0;

    for (;;) {
      if (respectRobots) {
        const refusal = await this.robotsRefusal(current);
        if (refusal) throw new RobotsRefusalError(refusal);
      }
      const hop = await this.hop(current, timeoutMs, maxAttempts, headers, startUrl);
      attempts += hop.attempts;
      waitedMs += hop.waitedMs;
      const response = hop.response;

      if (!REDIRECT_STATUSES.has(response.status)) {
        return { response, finalUrl: response.url || current, chain, waitedMs, attempts };
      }
      const location = response.headers.get('location');
      if (!location) {
        // A 3xx with no Location is not a redirect; report it as the answer it is.
        return { response, finalUrl: response.url || current, chain, waitedMs, attempts };
      }
      // Release the hop's body before the next request; a redirect body carries nothing we read.
      await drain(response);

      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        throw new RedirectError(`redirect to an unreadable location ("${location}") at ${current}`);
      }
      if (visited.has(next)) {
        throw new RedirectError(`redirect loop at ${next} (reached from ${current})`);
      }
      if (chain.length >= MAX_REDIRECTS) {
        throw new RedirectError(
          `more than ${MAX_REDIRECTS} redirects from ${startUrl} (last hop: ${current})`,
        );
      }
      visited.add(next);
      chain.push(next);
      current = next;
    }
  }

  /**
   * One URL, up to `maxAttempts` requests: `Retry-After` on 429, 500 ms × attempt after a 5xx or a
   * transport failure, and a sentence naming **this hop** when it gives up. The rate limiter is
   * acquired per request, so a retry is as polite as a first attempt.
   *
   * A 5xx on the last attempt is returned as the answer (the page really did answer 503); a 429 or
   * a transport failure is thrown.
   */
  private async hop(
    url: string,
    timeoutMs: number,
    maxAttempts: number,
    headers: Record<string, string> | undefined,
    startUrl: string,
  ): Promise<{ response: Awaited<ReturnType<typeof fetch>>; attempts: number; waitedMs: number }> {
    let attempts = 0;
    let waitedMs = 0;

    for (;;) {
      attempts += 1;
      waitedMs += await this.limiter.acquire(url);
      let response: Awaited<ReturnType<typeof fetch>>;
      try {
        response = await this.fetchImpl(url, {
          redirect: 'manual',
          headers: {
            'user-agent': this.userAgent,
            accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
            ...(headers ?? {}),
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (cause) {
        if (attempts >= maxAttempts) {
          const detail = describeFetchError(cause);
          const where = url === startUrl ? '' : ` (at ${url})`;
          throw new Error(`fetch failed after ${attempts} attempt(s) for ${startUrl}${where}: ${detail}`);
        }
        await this.sleep(500 * attempts);
        continue;
      }

      if (response.status === 429) {
        const delay = parseRetryAfter(response.headers.get('retry-after'));
        await drain(response);
        if (attempts >= maxAttempts) {
          throw new Error(`429 Too Many Requests after ${attempts} attempts: ${url}`);
        }
        await this.sleep(delay);
        continue;
      }
      if (response.status >= 500 && attempts < maxAttempts) {
        await drain(response);
        await this.sleep(500 * attempts);
        continue;
      }
      return { response, attempts, waitedMs };
    }
  }

  /**
   * The refusal sentence for `url`, or `null` when the fetch may proceed.
   *
   * Two rules the old code broke, both measured:
   *  - the file is at the **page's own origin**: `https://${host}/robots.txt` meant an `http` page
   *    never had its robots.txt read at all (the TLS handshake against an http origin fails, the
   *    catch swallows it, and every http site is crawled as if it had said nothing);
   *  - a file the server cannot serve (5xx, 429) is not permission — RFC 9309 §2.3.1.4 asks a
   *    crawler to assume complete disallow, where the old `if (response.ok)` simply read no rules.
   */
  private async robotsRefusal(url: string): Promise<string | null> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const origin = parsed.origin;
    const target = `${parsed.pathname || '/'}${parsed.search}`;
    const cached = this.robots.get(origin);
    const fresh = cached !== undefined && Date.now() - cached.fetchedAt < ROBOTS_TTL_MS;
    const entry = fresh ? cached : await this.loadRobots(origin);
    if (entry.refusal) return `blocked by robots.txt: ${url} — ${entry.refusal}`;
    const verdict = robotsAllows(entry.rules, target);
    if (verdict.allowed) return null;
    return `blocked by robots.txt: ${url} — "Disallow: ${verdict.rule?.pattern ?? ''}"`;
  }

  private async loadRobots(origin: string): Promise<RobotsEntry> {
    const robotsUrl = `${origin}/robots.txt`;
    const entry: RobotsEntry = {
      rules: { allow: [], disallow: [] },
      fetchedAt: Date.now(),
    };
    try {
      await this.limiter.acquire(robotsUrl);
      const response = await this.fetchImpl(robotsUrl, {
        redirect: 'follow',
        headers: { 'user-agent': this.userAgent },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) {
        const text = await response.text();
        entry.rules = robotsRulesFor(parseRobotsTxt(text), this.productToken);
      } else if (response.status === 429 || response.status >= 500) {
        // Not permission: the site is failing to serve the file, or asking crawlers to back off.
        entry.refusal = `robots.txt answered ${response.status} (the site is not granting access)`;
      }
      // Any other 4xx: RFC 9309 §2.3.1.3 — no restrictions.
    } catch {
      // No robots.txt, or the network/DNS failed: not a policy, so allow. The rate limiter still
      // applies to whatever we fetch next.
    }
    this.robots.set(origin, entry);
    return entry;
  }

  requestHistory() {
    return this.limiter.history();
  }

  hostOf = hostOf;
}

export function createHttpFetcher(options: HttpFetcherOptions = {}): HttpFetcher {
  return new HttpFetcher(options);
}

/**
 * Release a response body we are not going to read (a redirect, a retried 5xx/429). A body we
 * cannot drain is not a reason to fail the fetch.
 */
async function drain(response: Awaited<ReturnType<typeof fetch>>): Promise<void> {
  try {
    await response.arrayBuffer();
  } catch {
    // nothing to do: the socket is the server's problem, not the answer's
  }
}

/**
 * `fetch failed` on its own is undiagnosable: undici hides DNS, TLS and reset failures one or two
 * levels down in `cause`. A corpus run is only useful if the error text says what happened, so the
 * whole chain is flattened into the message.
 */
export function describeFetchError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  let depth = 0;
  while (current !== null && current !== undefined && depth < 5) {
    if (current instanceof Error) {
      const code = (current as NodeJS.ErrnoException).code;
      parts.push(code && !current.message.includes(code) ? `${current.message} (${code})` : current.message);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
    depth += 1;
  }
  return [...new Set(parts.filter(Boolean))].join(' ← ') || 'unknown error';
}
