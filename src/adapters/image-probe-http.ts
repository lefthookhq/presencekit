import { isAccessRefused } from '../core/health.js';
import { imageSize } from '../core/image-size.js';
import type { Fetcher, ImageAsset, ImageProbe } from '../core/types.js';

export interface HttpImageProbeOptions {
  timeoutMs?: number;
  /** Fetch mode for assets. An image on a listing page is a third-party surface. */
  mode?: 'own-listing' | 'third-party';
  /** Stop reading a body after this many bytes (a header is at most a few KiB). */
  maxBytes?: number;
}

/**
 * `ImageProbe` on top of the ordinary `Fetcher` port, so reading an asset inherits the same
 * politeness (one request per host per second, Retry-After, robots.txt in third-party mode) and the
 * same redirect rules instead of opening a second, unthrottled path to the network.
 *
 * The same distinction as link resolution: a target that *answered* 4xx/5xx is a broken asset
 * (`ok: false`); a robots refusal (never requested) or an access-refused status (401/403/451/999) is
 * `ok: null` — it exists, it was not readable from here. A format this build cannot measure is also
 * `ok: null` with the format named, never a pass and never a failure.
 */
export class HttpImageProbe implements ImageProbe {
  readonly name = 'http';
  private readonly fetcher: Fetcher;
  private readonly options: HttpImageProbeOptions;

  constructor(fetcher: Fetcher, options: HttpImageProbeOptions = {}) {
    this.fetcher = fetcher;
    this.options = options;
  }

  async probe(urls: string[], options: { maxUrls?: number } = {}): Promise<ImageAsset[]> {
    const limit = options.maxUrls ?? urls.length;
    const out: ImageAsset[] = [];
    for (const url of urls.slice(0, limit)) {
      try {
        const response = await this.fetcher.fetch({
          url,
          mode: this.options.mode ?? 'third-party',
          responseType: 'bytes',
          ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
        });
        const contentType = response.headers['content-type'] ?? null;
        if (isAccessRefused(response.status)) {
          out.push({
            url,
            status: response.status,
            ok: null,
            width: null,
            height: null,
            format: null,
            contentType,
            reason: 'access-refused',
            error: `HTTP ${response.status}: access refused — the asset exists but was not readable from here`,
          });
          continue;
        }
        if (response.status < 200 || response.status >= 400) {
          out.push({
            url,
            status: response.status,
            ok: false,
            width: null,
            height: null,
            format: null,
            contentType,
            error: `HTTP ${response.status}`,
          });
          continue;
        }
        const bytes = response.bodyBytes;
        if (!bytes || bytes.length === 0) {
          out.push({
            url,
            status: response.status,
            ok: null,
            width: null,
            height: null,
            format: null,
            contentType,
            reason: 'probe-failed',
            error: 'the asset answered but the body was not available to measure',
          });
          continue;
        }
        const size = imageSize(bytes.subarray(0, this.options.maxBytes ?? 64 * 1024));
        if (!size) {
          out.push({
            url,
            status: response.status,
            ok: null,
            width: null,
            height: null,
            format: null,
            contentType,
            reason: 'unsupported-format',
            error: `this build cannot measure ${contentType ?? 'this format'}`,
          });
          continue;
        }
        out.push({
          url,
          status: response.status,
          ok: true,
          width: size.width,
          height: size.height,
          format: size.format,
          contentType,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Same rule as the link checker: only a robots refusal is policy. A transport failure is a
        // real "could not read it", but it teaches nothing about whether the asset exists, so it is
        // `ok: null` too — an asset probe that fails is not a page with a missing logo.
        const refused = error instanceof Error && error.name === 'RobotsRefusalError';
        out.push({
          url,
          status: null,
          ok: null,
          width: null,
          height: null,
          format: null,
          reason: refused ? 'robots' : 'probe-failed',
          error: message,
        });
      }
    }
    return out;
  }
}

export function createHttpImageProbe(fetcher: Fetcher, options: HttpImageProbeOptions = {}): HttpImageProbe {
  return new HttpImageProbe(fetcher, options);
}
