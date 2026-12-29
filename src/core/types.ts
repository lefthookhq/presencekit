/**
 * Domain types for the presence/listings engine.
 *
 * Nothing in `src/core` performs network I/O. Fetching lives behind the
 * `Fetcher` port (see `src/adapters/fetch-http.ts`). Identity arrives as an
 * opaque `ownerId` string, so the kernel never assumes whose session it is.
 */

export type ListingStatus =
  | 'target'
  | 'verified'
  | 'applied'
  | 'in_review'
  | 'live'
  | 'rejected'
  | 'declined'
  | 'lapsed';

export type ClaimState = 'claimable' | 'claimed' | 'verified_mine' | 'unclaimable';

/** How the row got into the system. The graph covers tech shapes only, so this is not cosmetic. */
export type HowWeKnow = 'pinned' | 'discovered' | 'imported';

/** Borrowed surface shapes. `other` keeps arbitrary directories pinnable. */
export type ListingType =
  | 'partner_directory'
  | 'marketplace'
  | 'review_site'
  | 'industry_directory'
  | 'app_store'
  | 'other';

export type HealthAxis = 'allowed' | 'content' | 'performance';

/**
 * `blocked` is its own state, not a failure: the page exists and we were refused (bot challenge,
 * auth wall) or policy forbade reading it (robots). It is also not `unknown` — there is evidence the
 * surface is alive, just not readable from here.
 */
export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'unknown' | 'blocked';

export type DriftSeverity = 'cosmetic' | 'material' | 'policy' | 'liveness';

/**
 * Per-surface fetch policy. A port flag, not a scraper fork.
 *
 * Two words, one table: every door that takes a mode reads this list, so a typo is answered instead
 * of being silently cast to the default (`third-party` on the CLI meant `--mode own_listing` fetched
 * as if the page were someone else's — the conservative direction, but not the one that was asked for).
 */
export const FETCH_MODES = ['own-listing', 'third-party'] as const;
export type FetchMode = (typeof FETCH_MODES)[number];

export function isFetchMode(value: unknown): value is FetchMode {
  return typeof value === 'string' && (FETCH_MODES as readonly string[]).includes(value);
}

/** Which outbound links a check resolves: the pinned listing's own host, or every link on the page. */
export const LINK_SCOPES = ['same-host', 'all'] as const;
export type LinkScope = (typeof LINK_SCOPES)[number];

export function isLinkScope(value: unknown): value is LinkScope {
  return typeof value === 'string' && (LINK_SCOPES as readonly string[]).includes(value);
}

/** Approved copy master: what "the same everywhere" is measured against. */
export interface ListingFact {
  /** One-liner. */
  oneLiner: string | null;
  /** Approved blocks by target character count. */
  blocks: Partial<Record<'80' | '160' | '500' | '2000', string>>;
  /** Claims approved for use, each with its evidence source. */
  claims: Array<{ claim: string; source: string }>;
  canonicalUrls: string[];
  /** Required logo assets by label (e.g. `square-512`). */
  logos: Record<string, string>;
}

/** What a page says, distilled. This is the unit of drift comparison. */
export interface ListingFacts {
  name: string | null;
  title: string | null;
  description: string | null;
  canonical: string | null;
  headings: string[];
  categories: string[];
  claims: string[];
  /** Absolute, sorted, de-duplicated. */
  links: string[];
  images: string[];
  jsonLdTypes: string[];
  lang: string | null;
}

export interface Listing {
  id: string;
  /** The pinned URL. The pin is the system of record; discovery only suggests. */
  url: string;
  type: ListingType;
  name: string | null;
  /** Opaque owner from the identity port. Never derived here. */
  ownerId: string;
  claimState: ClaimState;
  status: ListingStatus;
  howWeKnow: HowWeKnow;
  programUrl: string | null;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Free-form labels from the adopter (ecosystem, business unit...). */
  tags: string[];
}

export interface FetchMeta {
  mode: FetchMode;
  finalUrl: string;
  attempts: number;
  /** Every URL the chain followed, in order (empty when the first request answered). */
  redirects: string[];
  durationMs: number;
  userAgent: string;
  respectRobots: boolean;
  /** The charset the body was decoded in, when the fetcher says (BOM / header / `<meta>` / utf-8). */
  charset?: string;
}

/**
 * Did this document declare itself to be *this listing*?
 *
 * `confirmed` — a name on the page equals the name the host approved for the listing.
 * `alias` — a name on the page equals one the host approved as another name for the same entity.
 * `unrelated` — the page names something else: a different company occupies the pinned URL.
 * `unknown` — the page carries no listing-level identity at all (a generic shell), or the policy
 * could not answer. Uncertainty, not a finding.
 */
export type IdentityVerdict = 'confirmed' | 'alias' | 'unrelated' | 'unknown';

/**
 * What the host says this listing is. Supplied by the host, never inferred by the kernel: the
 * approved name, any approved aliases, and — when the host knows them — the names the *surface*
 * uses for itself, so a generic shell reads as "no listing identity here" rather than as somebody
 * else's profile.
 */
export interface IdentityExpectation {
  /** The name the host has approved for this listing (its system of record). */
  name: string;
  /** Other names the host has approved for the same entity (a trading name, a handle). */
  aliases?: string[];
  /** Names the surface itself uses (e.g. its own site name). A page carrying only one of these is a shell. */
  shellNames?: string[];
}

/** The verdict, the reason and the evidence a reviewer needs. Never names an owner or a credential. */
export interface ObservationIdentity {
  verdict: IdentityVerdict;
  /** Which policy judged it (the host's `IdentityPolicy.name`). */
  policy: string;
  /** One sentence for staff review, naming what the page said and what was expected. */
  reason: string;
  /** The name on the page that matched, when something did. */
  matched: string | null;
  /** The identity the page carries (its `facts.name`), for review. */
  seen: string | null;
  evidence: Record<string, unknown>;
}

/**
 * Observation identity is a port: the kernel has no opinion about whose name is whose. A host wires
 * its own approved facts into it (`expectationIdentityPolicy` is the deterministic implementation the
 * kit ships), and a kit with no policy judges nothing.
 */
export interface IdentityPolicy {
  readonly name: string;
  /** The expectation for this listing, or `null` when the host has none (nothing is recorded). */
  expectation(listing: Listing): Promise<IdentityExpectation | null> | IdentityExpectation | null;
}

/** Immutable snapshot of one fetch. Every later claim cites a snapshot. */
export interface Observation {
  id: string;
  listingId: string;
  url: string;
  fetchedAt: string;
  httpStatus: number;
  contentType: string | null;
  bytes: number;
  /** sha256 of the normalized HTML, used to skip recomputation. */
  contentHash: string;
  facts: ListingFacts;
  /**
   * The status answered with no representation at all (204 / 205): whatever bytes arrived, they are
   * not a document, so `facts` is empty and nothing about the page can be graded or diffed. Absent
   * on observations written before this existed, and absent on every ordinary response.
   */
  noContent?: boolean;
  /**
   * What the host's `IdentityPolicy` said about whether this document is *this listing*. Absent when
   * no policy is configured or the policy holds no expectation for the listing, so a kit without a
   * policy behaves exactly as before. An observation whose verdict is `unrelated` or `unknown` read a
   * page, but not this listing's page: it is kept as evidence and can never serve as a content
   * baseline, overwrite the listing's name, or propose a correction.
   */
  identity?: ObservationIdentity;
  fetch: FetchMeta;
  /** Raw HTML is stored only when explicitly requested (snapshots grow fast). */
  snapshotId: string | null;
  rawHtml: string | null;
}

/**
 * Why a check was not judged. A closed vocabulary, not free text: `scoreAxis` refuses a check that
 * reports `ok: null` without one, and `pnpm proof:honest` requires every reason that exists to be
 * exercised by a real state and documented in `docs/honesty.md`. Prose belongs in `detail`; this is
 * the machine-readable half.
 *
 * The vocabulary has two families (`REASON_FAMILY` in `src/core/honesty.ts`):
 *
 *   - `inapplicable` — the rule itself does not apply: nothing was asked, or the capability that
 *     would answer it was never configured. The axis may still be healthy over what it graded.
 *   - `unmeasured` — the rule applies, and this check could not answer it (a budget left evidence
 *     unread, a checker answered nothing, the document is not this listing). The axis is `unknown`:
 *     a partial read is not a pass.
 *
 * Every `ok: null` row carries one, and `HealthCheck.inapplicable` is derived from it — a host can
 * keep reading the boolean it always read, and it can no longer disagree with the reason.
 */
export type CheckReason =
  /* inapplicable: nothing to ask */
  | 'access-refused'
  | 'no-program-rules'
  | 'no-copy-rule'
  | 'unclaimable-surface'
  | 'no-canonical'
  | 'links-not-enabled'
  | 'no-approved-copy'
  | 'no-performance-provider'
  | 'no-document'
  | 'error-page'
  | 'unsupported-format'
  | 'no-asset-rule'
  | 'no-image-probe'
  | 'no-outbound-links'
  | 'identity-unconfirmed'
  /* unmeasured: the rule applies, this check could not answer */
  | 'link-sample'
  | 'links-unreadable'
  | 'links-uncheckable'
  | 'image-sample'
  | 'images-unreadable'
  | 'copy-rule-unreadable'
  | 'policy-unanswered'
  | 'rules-unmeasured';

/** @deprecated the vocabulary now names both families; use {@link CheckReason}. */
export type InapplicableReason = CheckReason;

export interface HealthCheck {
  id: string;
  axis: HealthAxis;
  /** `null` means not applicable / no input: it is excluded from the score, never counted as a pass. */
  ok: boolean | null;
  weight: number;
  detail: string;
  /** Required whenever `ok` is `null`: the named reason from the closed vocabulary. */
  reason?: CheckReason;
  /** A check may assert that the axis cannot be judged at all: access refused or policy-blocked. */
  blocked?: boolean;
  /**
   * Derived from `reason` (never set by hand): the check had nothing to measure — the capability was
   * not configured here (no image probe, no link checker, no approved copy, no performance provider),
   * or the page gave the check no input (no canonical link to compare, no outbound link to resolve).
   * That is not the same as a check that ran and could not answer: an axis may still be healthy over
   * what it graded, whereas an unanswerable check must not produce a full pass.
   */
  inapplicable?: boolean;
  evidence?: Record<string, unknown>;
}

export interface HealthScore {
  listingId: string;
  observationId: string;
  axis: HealthAxis;
  /** 0-100 within this axis, or `null` when no check applied. Never a combined number. */
  score: number | null;
  status: HealthStatus;
  checks: HealthCheck[];
  computedAt: string;
}

export interface DriftChange {
  field: string;
  kind: 'added' | 'removed' | 'changed';
  severity: DriftSeverity;
  before: string | null;
  after: string | null;
  note: string;
}

export interface DriftReport {
  listingId: string;
  url: string;
  fromObservationId: string | null;
  toObservationId: string;
  fromFetchedAt: string | null;
  toFetchedAt: string;
  changes: DriftChange[];
  counts: Record<DriftSeverity, number>;
  /**
   * The observation the content fields were compared with. Usually the immediate predecessor; after a
   * failed read (a refusal, an error page, a 204) it is the last observation that served a document.
   * `null` means no content comparison was made — `contentSkipped` says why.
   */
  contentFrom?: { observationId: string; fetchedAt: string; httpStatus: number } | null;
  /**
   * Why content fields were not compared: this check read no document, or there was no earlier readable
   * observation (this check is the baseline). Distinct from a report with zero changes, which means the
   * page was read and said the same thing.
   */
  contentSkipped?: string | null;
}

export type ListingEventType =
  | 'imported'
  | 'checked'
  | 'drift'
  | 'status_changed'
  | 'note';

/** Append-only. "Did we fix it" is a query, not a memory. */
export interface ListingEvent {
  id: string;
  listingId: string;
  at: string;
  type: ListingEventType;
  /** Actor from the identity port, opaque. */
  actor: string | null;
  data: Record<string, unknown>;
}

/** Program rules for a shape: what the directory permits and requires. */
export interface ProgramRules {
  programUrl: string | null;
  shape: 'tech' | 'solution_si' | 'channel_var' | 'affiliate' | 'unknown';
  requiredFields: string[];
  bannedClaimPatterns: string[];
  /**
   * The description length the surface accepts, ascending — read as a **range**: `[min]` is a floor
   * with no ceiling, `[min, max]` is a floor and a ceiling. Empty means the surface declares no
   * submission description (the reviewer writes a review profile; an unknown surface has no rule).
   * `allowed.copy-length` grades both ends; a list that is not a floor/ceiling pair is `ok: null`.
   */
  descriptionLengths: number[];
  /**
   * The logo floor the surface enforces, or `null` for a surface that asks for no logo at all (a
   * review site's reviewer writes the profile; an unknown shape has no rule). `null` is a promise
   * like the empty `descriptionLengths` above: `allowed.asset-spec` is `inapplicable` there, never
   * `false` for an absent image and never a pass on an image that was never read.
   */
  logoMinPx: number | null;
}

export interface PerformanceSample {
  listingId: string;
  /** Sessions attributed to this directory in the window. */
  referralSessions: number;
  conversions: number;
  windowDays: number;
  capturedAt: string;
}

/* ------------------------------------------------------------------ ports */

export interface FetchRequest {
  url: string;
  mode: FetchMode;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /**
   * `text` (default) decodes the body in the charset it declares. `bytes` returns the body as it
   * arrived in `bodyBytes` and leaves `body` empty — for an asset (an image), where decoding text
   * from the bytes is both meaningless and lossy.
   */
  responseType?: 'text' | 'bytes';
}

export interface FetchResponse {
  url: string;
  finalUrl: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  /** The body as it arrived, when the request asked for `responseType: 'bytes'`. */
  bodyBytes?: Uint8Array;
  /** The byte length of the body as it arrived, before decoding (not the length of `body`). */
  bytes: number;
  /** The charset label the body was decoded in (BOM, `Content-Type`, `<meta>`, else `utf-8`). */
  charset?: string;
  fetchedAt: string;
  durationMs: number;
  /** Every URL the chain followed, in order (empty when the first request answered). */
  redirects: string[];
  attempts: number;
  /** The user agent the request actually carried, for the audit trail. */
  userAgent?: string;
}

/** The only thing allowed to touch the network. */
export interface Fetcher {
  fetch(request: FetchRequest): Promise<FetchResponse>;
}

export interface DiscoveredCandidate {
  url: string;
  type: ListingType;
  /** Why the provider thinks so. */
  reason: string;
  /** e.g. "you may be listed here" vs "you are absent here, so it's claimable". */
  verdict: 'listed' | 'absent' | 'unknown';
  confidence: number;
}

/** Discovery is a suggestion engine that can be unplugged. */
export interface DiscoveryProvider {
  readonly name: string;
  query(input: { ownerId: string; companyName: string; domain?: string }): Promise<DiscoveredCandidate[]>;
}

export interface PerformanceProvider {
  readonly name: string;
  sample(listing: Listing): Promise<PerformanceSample | null>;
}

export interface ApprovedFactsProvider {
  readonly name: string;
  forOwner(ownerId: string): Promise<ListingFact | null>;
}

export interface ProgramRulesProvider {
  readonly name: string;
  forListing(listing: Listing): Promise<ProgramRules | null>;
}

/** Identity is a port, not an issuer choice: two hosts mount this from day one. */
export interface IdentityProvider {
  readonly name: string;
  /** Resolve the caller to an opaque owner id. Never assume a session. */
  ownerFrom(actor: unknown): Promise<{ ownerId: string; actorId: string } | null>;
}

/* ------------------------------------------------------------------ store */

/** Result of resolving one outbound link. `status: null` means the fetch itself failed. */
export interface LinkResolution {
  url: string;
  status: number | null;
  /**
   * `true`: the target answered 2xx/3xx. `false`: it answered 4xx/5xx, or could not be reached at
   * all. `null`: the check was **not allowed to see an answer** — a `robots.txt` refusal means the
   * URL was never requested, and an access-refused status (401/403/451/999) means the page exists
   * behind a sign-in or bot wall. Neither is evidence of a broken link, so neither is a `false`.
   */
  ok: boolean | null;
  /** Why `ok` is not a plain answer. Absent when the target simply answered. */
  reason?: 'robots' | 'access-refused' | 'unreachable' | 'checker-failed';
  error?: string;
}

/**
 * Outbound link resolution is a port, not something core does: every resolved link is a real
 * request to a host we may not own, so the caller owns the budget and the politeness policy.
 */
export interface LinkChecker {
  readonly name: string;
  check(urls: string[], options?: { maxUrls?: number }): Promise<LinkResolution[]>;
}

/**
 * One image the page points at, as an *asset*: did it answer, and how big is it?
 *
 * `width`/`height` are `null` when the check could not learn them — an unsupported format (ICO,
 * AVIF), a body that was not an image, or a refusal. `ok: null` means the check was not allowed to
 * see an answer (robots, sign-in wall, unsupported format, probe failure) and is never evidence
 * that the asset is missing.
 */
export interface ImageAsset {
  url: string;
  ok: boolean | null;
  status: number | null;
  width: number | null;
  height: number | null;
  /** The format the bytes were recognised as (`png`, `jpeg`, `gif`, `webp`, `svg`), else `null`. */
  format: string | null;
  contentType?: string | null;
  reason?: 'robots' | 'access-refused' | 'unreachable' | 'unsupported-format' | 'probe-failed';
  error?: string;
}

/**
 * Asset measurement is a port for the same reason link resolution is: reading an image is a real
 * request to a host we may not own. Core never fetches; a host supplies the probe and its budget.
 */
export interface ImageProbe {
  readonly name: string;
  probe(urls: string[], options?: { maxUrls?: number }): Promise<ImageAsset[]>;
}

export interface ListingFilter {
  ownerId?: string;
  status?: ListingStatus[];
  type?: ListingType[];
  tag?: string;
}

/**
 * One process, one writer at a time. Adapters serialize their own writes; the
 * store never fans out to another schema (no cross-schema reads).
 */
export interface Store {
  readonly name: string;
  init(): Promise<void>;
  putListing(listing: Listing): Promise<Listing>;
  getListing(id: string): Promise<Listing | null>;
  findListingByUrl(url: string): Promise<Listing | null>;
  listListings(filter?: ListingFilter): Promise<Listing[]>;
  appendObservation(observation: Observation): Promise<void>;
  latestObservation(listingId: string): Promise<Observation | null>;
  previousObservation(listingId: string): Promise<Observation | null>;
  listObservations(listingId: string, limit?: number): Promise<Observation[]>;
  appendHealthScores(scores: HealthScore[]): Promise<void>;
  latestHealth(listingId: string): Promise<HealthScore[]>;
  listHealthScores(listingId: string, limit?: number): Promise<HealthScore[]>;
  appendEvent(event: ListingEvent): Promise<void>;
  listEvents(listingId: string, limit?: number): Promise<ListingEvent[]>;
  close(): Promise<void>;
}
