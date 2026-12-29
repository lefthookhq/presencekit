/**
 * presencekit — the presence/listings engine kernel.
 *
 * URL-first: you pin a listing, the kernel distils what the page says, scores it
 * on three independent axes, and diffs it against the last check. Discovery is a
 * port with a working null implementation, so everything except "find new
 * surfaces" works with zero configuration.
 *
 * Nothing under `core/` performs network I/O. `HttpFetcher` is the only adapter
 * that touches the network, and identity arrives as an opaque owner id.
 */

import { readFileSync } from 'node:fs';

export * from './core/types.js';
export { PresenceEngine, guessListingType, eventId, diffRefusal, ListingOwnedError, ListingDuplicateError, listingOwnedRefusal, checkIdentityRefusal, checkDuplicateRefusal, importMovedRefusal, importDuplicateRefusal, selfIdentities, answeredAddresses } from './core/engine.js';
export type {
  PresenceEngineOptions,
  ImportOptions,
  ImportResult,
  CheckSelector,
  CheckResult,
  ListingSummary,
  DiffState,
} from './core/engine.js';
export {
  extractFacts,
  contentHash,
  normalizeUrl,
  sameUrl,
  urlIdentity,
  listingIdFor,
  InvalidUrlError,
  isPinnableUrl,
  redactUrl,
  urlRefusal,
  htmlToText,
  sentencesOf,
  decodeEntities,
  collapse,
  stripTags,
  absoluteUrl,
  documentBase,
  parseAttributes,
} from './core/extract.js';
export type { ExtractOptions } from './core/extract.js';
export { computeHealth, healthSummary, allowedChecks, contentChecks, performanceChecks, scoreAxis, descriptionBounds, isNoContentStatus, servesContent, contentSkipReason, redirectChainDetail, unansweredReason, pageStability, DEFAULT_RULES, READABILITY_FLOOR } from './core/health.js';
export {
  INAPPLICABLE_REASONS,
  REASON_FAMILY,
  REASON_KEYS,
  INAPPLICABLE_KEYS,
  UNMEASURED_KEYS,
  isInapplicableReason,
  checkProblems,
  assertHonestChecks,
  auditScore,
  auditHealth,
} from './core/honesty.js';
export type { ReasonCount, HonestyReport } from './core/honesty.js';
export {
  normalizeIdentityName,
  judgeIdentity,
  expectationIdentityPolicy,
  nullIdentityPolicy,
  identityBlocksFacts,
} from './core/identity.js';
export type { IdentityJudgementInput } from './core/identity.js';
export { TYPE_PROFILES, profileFor, rulesFor, LISTING_TYPES, isListingType, InvalidTypeError, typeRefusal } from './core/profiles.js';
export type { HealthContext, ScoreOptions } from './core/health.js';
export { diffFacts, buildDriftReport, classifyField, driftWeight, hasMaterialDrift } from './core/drift.js';
export type { DiffOptions, DriftReportOptions } from './core/drift.js';
export {
  canTransition,
  assertTransition,
  ALLOWED_TRANSITIONS,
  TERMINAL_STATUSES,
  LISTING_STATUSES,
  isListingStatus,
} from './core/status.js';
export { HostRateLimiter, parseRetryAfter, fetchPolicy, hostOf } from './core/politeness.js';
export type { PolitenessOptions, FetchPolicy } from './core/politeness.js';
export { createNullDiscoveryProvider, nullDiscoveryProvider } from './core/discovery.js';
export { nextStepFor, summariseSteps, NEXT_STEP_STAGES, NEXT_STEP_TONES } from './core/nextstep.js';
export type { NextStep, NextStepStage, NextStepTone, NextStepInput } from './core/nextstep.js';
export {
  effectiveCanonical,
  descriptionFor,
  validateProfile,
} from './core/canonical.js';
export type {
  CanonicalProfile,
  CanonicalIdentity,
  CanonicalPlace,
  CanonicalClaim,
  CanonicalAsset,
  EffectiveCanonical,
} from './core/canonical.js';
export type { CanonicalProfileProvider } from './core/engine.js';

export { MemoryStore } from './adapters/store-memory.js';
export { FsStore, createFsStore, StoreReadError } from './adapters/store-fs.js';
export type { FsStoreOptions, StoreNotice } from './adapters/store-fs.js';
export { SqliteStore, createSqliteStore } from './adapters/store-sqlite.js';
export {
  PostgresStore,
  createPostgresStore,
  pgClientFromSql,
  POSTGRES_SCHEMA_SQL,
} from './adapters/store-postgres.js';
export type { PgClient, PostgresStoreOptions, SqlFunctionClient } from './adapters/store-postgres.js';
export {
  HttpFetcher,
  createHttpFetcher,
  MAX_REDIRECTS,
  RobotsRefusalError,
  RedirectError,
} from './adapters/fetch-http.js';
export type { HttpFetcherOptions, RobotsEntry } from './adapters/fetch-http.js';
export {
  parseRobotsTxt,
  robotsRulesFor,
  robotsPatternMatches,
  robotsAllows,
} from './core/robots.js';
export type { RobotsGroup, RobotsRules, RobotsVerdict } from './core/robots.js';
export {
  decodePage,
  charsetFromContentType,
  charsetFromMeta,
  bomCharset,
  fixWindows1252,
  META_SCAN_BYTES,
} from './core/charset.js';
export type { DecodedPage, CharsetSource } from './core/charset.js';
export { HttpLinkChecker, createHttpLinkChecker } from './adapters/link-checker-http.js';
export type { HttpLinkCheckerOptions } from './adapters/link-checker-http.js';
export { HttpImageProbe, createHttpImageProbe } from './adapters/image-probe-http.js';
export type { HttpImageProbeOptions } from './adapters/image-probe-http.js';
export { imageSize } from './core/image-size.js';
export type { ImageDimensions } from './core/image-size.js';
export { startServer, openApiDocument, tokenIdentityProvider, REST_VERSION } from './rest/server.js';
export type { RestOptions, PresenceServer } from './rest/server.js';
export { MCP_PROTOCOL_VERSION, MCP_VERSION, createMcpHandler, serveStdio, toolDefinitions } from './mcp/server.js';
export type { McpOptions, McpHandler, McpTool, JsonRpcResponse, JsonRpcPayload, StdioOptions } from './mcp/server.js';
export { createStoreFromSpec, StoreSpecError } from './adapters/factory.js';
export type { StoreSpecOptions } from './adapters/factory.js';

/**
 * The package's own version, read from the manifest that ships beside `dist/` rather than typed out
 * here. A literal silently disagrees with the tarball the moment `changeset version` bumps it, and
 * `scripts/install-proof.mjs` asserts the installed package reports the version it was packed as.
 */
function readKernelVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof manifest.version === 'string' && manifest.version.length > 0 ? manifest.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const KERNEL_VERSION = readKernelVersion();
export * from './core/distribution.js';
export * from './core/reconciliation.js';
