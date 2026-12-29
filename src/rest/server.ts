import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { diffRefusal, ListingDuplicateError, ListingOwnedError, type PresenceEngine } from '../core/engine.js';
import type { DiscoveryProvider, IdentityProvider, ListingStatus, ListingType } from '../core/types.js';
import { assertDiscoveryPort, nullDiscoveryProvider } from '../core/discovery.js';
import { ALLOWED_TRANSITIONS, LISTING_STATUSES, isListingStatus } from '../core/status.js';
import { isPinnableUrl, redactUrl, urlRefusal } from '../core/extract.js';
import { LISTING_TYPES, isListingType, typeRefusal } from '../core/profiles.js';

export interface RestOptions {
  engine: PresenceEngine;
  host?: string;
  port?: number;
  /**
   * Static token → opaque owner id. This is the CLI's convenience identity, not the port: pass
   * `identity` instead when the host has real sessions. Supplying both fails the start — whichever
   * lost would be configured and silently dead.
   */
  tokens?: Record<string, string>;
  /**
   * The identity port's implementation — the seam for a host whose callers arrive with a session,
   * a cookie or an API key rather than a static token map. Every route resolves its owner through
   * `ownerFrom(actor)`, and the actor it returns is what the events name. Defaults to
   * `tokenIdentityProvider(tokens)`; `assertIdentityPort` runs at boot, so a provider without
   * `ownerFrom()` fails the start instead of answering 401 to every request.
   */
  identity?: IdentityProvider;
  /**
   * The discovery port's implementation. Defaults to the null provider, which answers with no
   * candidates — so every other route works with zero discovery configured. A host that sells
   * discovery passes its own provider here; `assertDiscoveryPort` runs at boot, so a provider
   * without `query()` fails the start instead of the first request.
   */
  discovery?: DiscoveryProvider;
}

export const REST_VERSION = '0.0.0';

/**
 * Static-token identity for the CLI-hosted server. It is an `IdentityProvider` like any other: the
 * request never chooses its owner, the token does, and a host that has real sessions supplies its
 * own provider instead of using this one.
 */
export function tokenIdentityProvider(tokens: Record<string, string>): IdentityProvider {
  return {
    name: 'static-tokens',
    async ownerFrom(actor) {
      const token = typeof actor === 'string' ? actor : '';
      // Own properties only: an unconfigured `Bearer constructor` / `__proto__` / `toString` is a
      // plain object's inherited member, and a truthiness check made each of them a valid credential.
      if (token === '' || !Object.hasOwn(tokens, token)) return null;
      const ownerId = tokens[token];
      if (typeof ownerId !== 'string' || ownerId === '') return null;
      return { ownerId, actorId: `token:${ownerId}` };
    },
  };
}

export interface PresenceServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

/**
 * A supplied identity must be a provider, and a start must not be handed two. Both checks run
 * before the socket opens: a misconfigured identity that only showed up as 401 on every request
 * would read as "wrong password" to the one person who could fix it.
 */
function assertIdentityPort(identity: IdentityProvider | undefined, tokens: Record<string, string> | undefined): void {
  if (identity && tokens && Object.keys(tokens).length > 0) {
    throw new Error(
      'startServer received both identity and tokens; supply one — a static token map is itself an identity provider, so the other would be configured and never consulted',
    );
  }
  if (identity && typeof identity.ownerFrom !== 'function') {
    throw new Error(`identity provider ${identity.name} does not implement ownerFrom(actor)`);
  }
}

export async function startServer(options: RestOptions): Promise<PresenceServer> {
  assertIdentityPort(options.identity, options.tokens);
  const identity = options.identity ?? tokenIdentityProvider(options.tokens ?? {});
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8484;
  const discovery = options.discovery ?? nullDiscoveryProvider;
  assertDiscoveryPort(discovery);

  const server = createServer((req, res) => {
    handle(req, res, options.engine, identity, discovery).catch((error) => {
      send(res, 500, { error: 'internal_error', message: error?.message ?? String(error) });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;

  return {
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  engine: PresenceEngine,
  identity: IdentityProvider,
  discovery: DiscoveryProvider,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method ?? 'GET';

  if (path === '/' && method === 'GET') {
    send(res, 200, {
      name: 'presencekit',
      version: REST_VERSION,
      openapi: '/openapi.json',
      endpoints: [
        'GET /api/listings',
        'POST /api/listings',
        'GET /api/listings/{id}',
        'POST /api/listings/{id}/check',
        'GET /api/listings/{id}/diff',
        'POST /api/listings/{id}/status',
        'GET /api/discovery',
        'GET /health',
      ],
    });
    return;
  }

  if (path === '/openapi.json' && method === 'GET') {
    send(res, 200, openApiDocument());
    return;
  }

  if (path === '/health' && method === 'GET') {
    send(res, 200, { ok: true });
    return;
  }

  const principal = await identity.ownerFrom(bearer(req));
  if (!principal) {
    send(res, 401, { error: 'unauthorized', message: 'Supply a bearer token for a known owner.' });
    return;
  }
  const ownerId = principal.ownerId;

  if (path === '/api/listings' && method === 'GET') {
    const summaries = await engine.list({ ownerId });
    send(res, 200, { listings: summaries.map(summaryJson) });
    return;
  }

  if (path === '/api/listings' && method === 'POST') {
    const body = await readJson(req);
    const target = typeof body?.url === 'string' ? body.url.trim() : '';
    if (!target) {
      send(res, 400, { error: 'url_required', message: 'POST {"url": "https://…"}' });
      return;
    }
    if (!isPinnableUrl(target)) {
      // The kernel's own sentence: a URL it cannot pin is a bad request, not a server fault.
      send(res, 400, { error: 'invalid_url', message: urlRefusal(target), url: redactUrl(target) });
      return;
    }
    // A type is a vocabulary word here too: an unknown one used to be cast into the engine and
    // stored verbatim, so the row graded as `other` with nothing saying why.
    if (body?.type !== undefined && !isListingType(body.type)) {
      send(res, 400, { error: 'invalid_type', message: typeRefusal(body.type), allowed: LISTING_TYPES });
      return;
    }
    let imported;
    try {
      [imported] = await engine.importUrls([target], {
        ownerId,
        actor: principal.actorId,
        ...(typeof body?.type === 'string' ? { type: body.type as ListingType } : {}),
      });
    } catch (cause) {
      if (cause instanceof ListingOwnedError) {
        // A URL another owner pinned is a conflict with the store, not a bad request and not a
        // server fault. The body carries the kernel's sentence and never the other owner's id.
        send(res, 409, { error: 'listing_owned', message: cause.message, url: redactUrl(target) });
        return;
      }
      if (cause instanceof ListingDuplicateError) {
        // The same page held twice by this owner, reached by re-importing a pin the site has moved:
        // a conflict about the store's rows, not a server fault, and nobody else's facts are involved.
        send(res, 409, { error: 'listing_duplicate', message: cause.message, url: redactUrl(target) });
        return;
      }
      throw cause;
    }
    if (!imported) {
      send(res, 502, { error: 'fetch_failed', message: 'the import produced no result' });
      return;
    }
    if (imported.error && !imported.observation) {
      send(res, 502, { error: 'fetch_failed', message: imported.error, url: imported.listing.url });
      return;
    }
    send(res, 201, { listing: listingJson(imported) });
    return;
  }

  const idMatch = /^\/api\/listings\/([^/]+)(?:\/(check|diff|status))?$/.exec(path);
  if (idMatch) {
    const id = decodeURIComponent(idMatch[1] as string);
    const action = idMatch[2];
    const listing = await engine.ownedListing(ownerId, id);
    // Another owner's row answers 404, never 403.
    if (!listing) {
      send(res, 404, { error: 'not_found' });
      return;
    }

    if (!action && method === 'GET') {
      const detail = await engine.detail(id);
      send(res, 200, {
        listing: {
          ...listing,
          axes: (detail?.health ?? []).map((score) => ({
            axis: score.axis,
            status: score.status,
            score: score.score,
            checks: score.checks,
          })),
          observations: detail?.observations.length ?? 0,
        },
      });
      return;
    }

    if (action === 'check' && method === 'POST') {
      const [result] = await engine.check({ ids: [id], ownerId });
      if (!result) {
        send(res, 404, { error: 'not_found' });
        return;
      }
      if (result.refusal) {
        // A conflict, not an outage: the page this pin now answers under is another owner's listing
        // (`listing_owned`) or this owner's other listing for the same page (`listing_duplicate`).
        // Answered as 409 the way the import door answers a pinned URL — never 502.
        send(res, 409, { error: result.refusal, message: result.error });
        return;
      }
      if (result.error && !result.observation) {
        send(res, 502, { error: 'fetch_failed', message: result.error });
        return;
      }
      send(res, 200, {
        listing: listingJson(result),
        drift: result.drift ? { counts: result.drift.counts, changes: result.drift.changes } : null,
      });
      return;
    }

    if (action === 'diff' && method === 'GET') {
      // Null is an answer: one observation is a baseline and the kernel does not invent a delta —
      // but say *why* it is null and how many observations exist, the way the MCP tool does.
      const state = await engine.diffState(id);
      send(
        res,
        200,
        state && state.report
          ? { diff: state.report, observations: state.observations }
          : { diff: null, observations: state?.observations ?? 0, reason: diffRefusal(state?.observations ?? 0) },
      );
      return;
    }

    if (action === 'status' && method === 'POST') {
      const body = await readJson(req);
      const raw = body?.to;
      // A missing or unknown word is a bad request, not a refused transition: the two answer
      // different questions ("did you send a status?" vs "may this listing go there?") and a
      // caller that retries a 409 with the same word would loop.
      if (!isListingStatus(raw)) {
        send(res, 400, {
          error: 'to_required',
          message: 'POST {"to": "<status>"}',
          allowed: LISTING_STATUSES,
        });
        return;
      }
      const from = listing.status;
      try {
        const updated = await engine.transition(id, raw, principal.actorId);
        send(res, 200, { listing: updated });
      } catch (error) {
        // The allowed set is the kernel's own table, read at answer time — a host that re-renders
        // the 409 cannot show a set the transition function would disagree with.
        send(res, 409, {
          error: 'illegal_transition',
          message: error instanceof Error ? error.message : String(error),
          from,
          to: raw,
          allowed: ALLOWED_TRANSITIONS[from] ?? [],
        });
      }
      return;
    }

    send(res, 405, { error: 'method_not_allowed' });
    return;
  }

  if (path === '/api/discovery' && method === 'GET') {
    // The port, not a constant: `?company=` (and optional `?domain=`) are the inputs a provider
    // reasons about, and the owner is the identity's — never a query parameter. The null provider
    // answers `{ candidates: [], provider: 'null' }`, which is why the product works with nothing set.
    const companyName = (url.searchParams.get('company') ?? '').trim();
    const domain = (url.searchParams.get('domain') ?? '').trim() || undefined;
    try {
      const candidates = await discovery.query({ ownerId, companyName, ...(domain ? { domain } : {}) });
      send(res, 200, { candidates, provider: discovery.name });
    } catch (error) {
      // A provider that throws is a failed suggestion, not an empty one — never a fake `[]`.
      send(res, 502, {
        error: 'discovery_failed',
        provider: discovery.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }

  if (path === '/api/discovery') {
    send(res, 405, { error: 'method_not_allowed' });
    return;
  }

  send(res, 404, { error: 'not_found' });
}

function listingJson(result: {
  listing: { id: string; url: string; name: string | null; type: string; status: string; claimState: string; howWeKnow: string; lastCheckedAt: string | null; ownerId: string };
  health: Array<{ axis: string; status: string; score: number | null; checks: unknown }>;
  observation: { httpStatus: number; fetchedAt: string } | null;
}) {
  return {
    id: result.listing.id,
    url: result.listing.url,
    name: result.listing.name,
    type: result.listing.type,
    status: result.listing.status,
    claimState: result.listing.claimState,
    howWeKnow: result.listing.howWeKnow,
    lastCheckedAt: result.listing.lastCheckedAt,
    observedStatus: result.observation?.httpStatus ?? null,
    axes: result.health.map((score) => ({
      axis: score.axis,
      status: score.status,
      score: score.score,
      checks: score.checks,
    })),
  };
}

function summaryJson(summary: {
  listing: { id: string; url: string; name: string | null; type: string; status: string; lastCheckedAt: string | null };
  health: Array<{ axis: string; status: string; score: number | null }>;
  drift: { counts: Record<string, number> } | null;
}) {
  return {
    id: summary.listing.id,
    url: summary.listing.url,
    name: summary.listing.name,
    type: summary.listing.type,
    status: summary.listing.status,
    lastCheckedAt: summary.listing.lastCheckedAt,
    axes: summary.health.map((score) => ({ axis: score.axis, status: score.status, score: score.score })),
    drift: summary.drift ? summary.drift.counts : null,
  };
}

function bearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? (match[1] as string) : null;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += (chunk as Buffer).length;
    if (bytes > 256 * 1024) return null;
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

export function openApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'presencekit',
      version: REST_VERSION,
      description:
        'URL-first presence/listings kernel over the same core the CLI uses. Three independent health axes, never one score. Bearer tokens map to opaque owners; another owner\'s listing answers 404. Identity is a port: the token is resolved by the host\'s `IdentityProvider`, supplied as `startServer({ identity })` — the CLI serves a static token map, and a host with real sessions passes its own.',
    },
    servers: [
      {
        // Relative on purpose: the document is served at /openapi.json, so resolving this against
        // its own URL names whichever origin (and port, and domain) the host mounted the door on.
        // A constant here hands a self-hoster a document that points at 127.0.0.1:8484 — measured
        // at port 52587 before this line changed.
        url: '/',
      },
    ],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: {
        Axis: {
          type: 'object',
          properties: {
            axis: { enum: ['allowed', 'content', 'performance'] },
            status: { enum: ['healthy', 'degraded', 'unhealthy', 'unknown'] },
            score: { type: ['integer', 'null'], minimum: 0, maximum: 100 },
            checks: { type: 'array', items: { type: 'object' } },
          },
        },
      },
    },
    paths: {
      '/api/listings': {
        get: { summary: 'List your listings with three independent health axes', responses: { 200: { description: 'ok' }, 401: { description: 'unauthorized' } } },
        post: {
          summary: 'Pin a URL, check it once, score it',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['url'],
                  properties: {
                    url: { type: 'string', format: 'uri' },
                    type: {
                      type: 'string',
                      enum: LISTING_TYPES,
                      description: 'Override the guessed surface type. On a listing you already pinned this replaces the stored type (and the profile it grades against). An unknown word is `400 invalid_type`.',
                    },
                  },
                },
              },
            },
          },
          responses: {
            201: { description: 'imported' },
            400: { description: 'invalid url, or a `type` outside the vocabulary' },
            401: { description: 'unauthorized' },
            409: {
              description:
                'conflict with the store: the URL is already pinned by another owner (`listing_owned`), or it is this owner’s own pin whose page the site now answers from another listing this owner holds (`listing_duplicate`); nothing was written',
            },
            502: { description: 'fetch failed' },
          },
        },
      },
      '/api/listings/{id}': {
        get: {
          summary: 'One listing, with the checks behind each score',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'ok' }, 401: { description: 'unauthorized' }, 404: { description: 'not found for this owner' } },
        },
      },
      '/api/listings/{id}/check': {
        post: {
          summary: 'Re-check one listing now',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'checked' }, 401: { description: 'unauthorized' }, 404: { description: 'not found' }, 409: { description: 'conflict: the page this pin now answers under is another owner’s listing (`listing_owned`) or this owner’s other listing for the same page (`listing_duplicate`); nothing was recorded' }, 502: { description: 'fetch failed' } },
        },
      },
      '/api/listings/{id}/diff': {
        get: {
          summary: 'Drift between the last two checks',
          description:
            'Answers `{ diff, observations }`. `diff` is `null` until there are two observations, and then the body also carries `reason` — `no observations yet` or `a baseline is not a delta` — so a client can tell an unchecked listing from a baseline instead of reading one null for both.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: { description: 'drift report with `observations`, or `{ diff: null, observations, reason }` before a second check' },
            401: { description: 'unauthorized' },
            404: { description: 'not found for this owner' },
          },
        },
      },
      '/api/listings/{id}/status': {
        post: {
          summary: 'Move a listing along the status machine',
          description:
            'The verdict is `canTransition` over ALLOWED_TRANSITIONS. An illegal move answers 409 with `from`, `to` and the `allowed` set the kernel would accept from the current status.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['to'],
                  properties: {
                    to: { type: 'string', enum: LISTING_STATUSES },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'updated' },
            400: { description: 'no `to`, or a word that is not a status — `allowed` names the eight' },
            401: { description: 'unauthorized' },
            404: { description: 'not found for this owner' },
            409: { description: 'illegal transition — `from`, `to` and the `allowed` set' },
          },
        },
      },
      '/api/discovery': {
        get: {
          summary: 'Suggested surfaces from the configured discovery provider',
          description:
            'The kernel ships a null provider, so an unconfigured server answers `{ candidates: [], provider: "null" }` and every other route still works. A host passes a provider as `RestOptions.discovery`; candidates are suggestions — the pin is the system of record. A provider that throws answers 502 `discovery_failed`, never an empty list.',
          parameters: [
            { name: 'company', in: 'query', required: false, schema: { type: 'string' }, description: 'The company name the provider reasons about.' },
            { name: 'domain', in: 'query', required: false, schema: { type: 'string' }, description: "The company's own domain, when the provider wants one." },
          ],
          responses: {
            200: { description: '`candidates` plus the name of the `provider` that answered' },
            401: { description: 'unauthorized' },
            405: { description: 'GET only' },
            502: { description: 'the provider threw — `discovery_failed` with its message' },
          },
        },
      },
      '/health': { get: { summary: 'Server liveness', security: [], responses: { 200: { description: 'ok' } } } },
    },
  };
}
