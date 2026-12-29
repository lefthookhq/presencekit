import { isAccessRefused } from '../core/health.js';
import type { Fetcher, LinkChecker, LinkResolution } from '../core/types.js';

export interface HttpLinkCheckerOptions {
  timeoutMs?: number;
  /** Fetch mode for link resolution. Outbound links on a listing are third-party surfaces. */
  mode?: 'own-listing' | 'third-party';
}

/**
 * `LinkChecker` on top of the ordinary `Fetcher` port, so link resolution inherits the same
 * politeness (one request per host per second, Retry-After, robots in third-party mode) instead of
 * opening a second, unthrottled path to the network.
 *
 * The engine decides how many links to resolve (`linkBudget`) and which ones (`linkScope`); this
 * adapter never expands that set.
 *
 * A link is only called broken when the target *answered* badly. Two cases answer nothing:
 * a `robots.txt` refusal (the URL was never requested — the fetcher throws before the request) and
 * an access-refused status (401/403/451/999), which the kernel already treats on the listing's own
 * axis as "the surface exists but was not readable from here". Both resolve to `ok: null` with a
 * reason, so a health row cannot report a sign-in wall or a crawler refusal as a dead link.
 */
export class HttpLinkChecker implements LinkChecker {
  readonly name = 'http';
  private readonly fetcher: Fetcher;
  private readonly options: HttpLinkCheckerOptions;

  constructor(fetcher: Fetcher, options: HttpLinkCheckerOptions = {}) {
    this.fetcher = fetcher;
    this.options = options;
  }

  async check(urls: string[], options: { maxUrls?: number } = {}): Promise<LinkResolution[]> {
    const limit = options.maxUrls ?? urls.length;
    const out: LinkResolution[] = [];
    for (const url of urls.slice(0, limit)) {
      try {
        const response = await this.fetcher.fetch({
          url,
          mode: this.options.mode ?? 'third-party',
          ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
        });
        if (isAccessRefused(response.status)) {
          out.push({
            url,
            status: response.status,
            ok: null,
            reason: 'access-refused',
            error: `HTTP ${response.status}: access refused — the link exists but was not readable from here`,
          });
          continue;
        }
        out.push({
          url,
          status: response.status,
          // A link that only redirects is not a dead link; 4xx/5xx is.
          ok: response.status >= 200 && response.status < 400,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A robots refusal is policy, not a network fault: the URL was never requested, so nothing
        // was learned about the link itself. `instanceof` is not enough — a host may supply its own
        // fetcher (or a second copy of this package), so the error name is the contract.
        const refused =
          error instanceof Error && error.name === 'RobotsRefusalError';
        out.push({
          url,
          status: null,
          ok: refused ? null : false,
          reason: refused ? 'robots' : 'unreachable',
          error: message,
        });
      }
    }
    return out;
  }
}

export function createHttpLinkChecker(fetcher: Fetcher, options: HttpLinkCheckerOptions = {}): HttpLinkChecker {
  return new HttpLinkChecker(fetcher, options);
}
