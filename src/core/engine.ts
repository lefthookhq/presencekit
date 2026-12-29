import { randomUUID } from 'node:crypto';
import { buildDriftReport } from './drift.js';
import {
  contentHash,
  extractFacts,
  InvalidUrlError,
  isPinnableUrl,
  listingIdFor,
  normalizeUrl,
  redactUrl,
  urlIdentity,
} from './extract.js';
import { effectiveCanonical, type CanonicalProfile } from './canonical.js';
import { computeHealth, isAccessRefused, isNoContentStatus, nonHtmlContentType, redirectChainDetail, servesContent } from './health.js';
import { identityBlocksFacts, judgeIdentity } from './identity.js';
import { InvalidTypeError, isListingType, typeRefusal } from './profiles.js';
import { canTransition } from './status.js';
import type {
  ApprovedFactsProvider,
  ClaimState,
  DriftReport,
  Fetcher,
  FetchMode,
  HealthScore,
  HowWeKnow,
  ImageAsset,
  ImageProbe,
  LinkChecker,
  LinkResolution,
  LinkScope,
  Listing,
  ListingFact,
  ListingFilter,
  ListingStatus,
  ListingType,
  IdentityExpectation,
  IdentityPolicy,
  Observation,
  ObservationIdentity,
  PerformanceProvider,
  ProgramRules,
  ProgramRulesProvider,
  Store,
} from './types.js';

/**
 * The page's own addresses, as link identities: the URL it was asked for, the URL it landed on,
 * and every hop between. A link to any of these is a link to the page itself, not an outbound one.
 */
export function selfIdentities(observation: Observation): Set<string> {
  const urls = [
    observation.url,
    observation.fetch?.finalUrl,
    ...(observation.fetch?.redirects ?? []),
  ];
  return new Set(
    urls
      .filter((url): url is string => typeof url === 'string' && url.length > 0)
      .map((url) => urlIdentity(url)),
  );
}

/**
 * The addresses other than the one that was asked for under which this request was answered: every
 * hop it was redirected through and the URL it landed on, as link identities, in the order walked.
 *
 * A pin's identity is the URL a caller typed (`listingIdFor(url)`), so one page reachable as
 * `http://x` and `https://x` has two identities. Measured before this function existed: importing
 * both spellings stored **two rows for one page**, and two owners each pinned the same page through
 * the two spellings, neither seeing the owner conflict — because that conflict is keyed on the same
 * identity. The page's other addresses are only knowable after a request, which is why the caller
 * checks them there.
 */
export function answeredAddresses(observation: Observation): string[] {
  const seen = new Set<string>([urlIdentity(observation.url)]);
  const addresses: string[] = [];
  for (const url of [...(observation.fetch?.redirects ?? []), observation.fetch?.finalUrl]) {
    if (typeof url !== 'string' || url.length === 0) continue;
    const identity = urlIdentity(url);
    if (seen.has(identity)) continue;
    seen.add(identity);
    addresses.push(identity);
  }
  return addresses;
}

export interface PresenceEngineOptions {
  store: Store;
  fetcher: Fetcher;
  now?: () => Date;
  /** Defaults to `third-party`: a nickname does not make a page ours. */
  fetchMode?: FetchMode;
  userAgent?: string;
  /** Persist raw HTML per observation. Off by default: snapshots grow fast. */
  storeSnapshots?: boolean;
  approvedFacts?: ApprovedFactsProvider;
  /**
   * The canonical profile — one definition of what the company says about itself, plus the
   * per-place mapping. When present it decides required fields, the copy target and which claims a
   * surface may receive; it supersedes `approvedFacts`.
   */
  canonicalProfile?: CanonicalProfileProvider;
  programRules?: ProgramRulesProvider;
  performance?: PerformanceProvider;
  /** Resolves outbound links for content.no-dead-links. Off unless set with `linkBudget > 0`. */
  linkChecker?: LinkChecker;
  /** How many outbound links to resolve per check. 0 (default) leaves the check inapplicable. */
  linkBudget?: number;
  /** Which links to resolve: only the pinned listing's own host (default) or every link. */
  linkScope?: LinkScope;
  /**
   * Measures the page's images for `allowed.asset-spec`. Off unless set with `imageBudget > 0`:
   * every probe is a real request, and the check reports `ok: null` when none ran.
   */
  imageProbe?: ImageProbe;
  /** How many images to measure per check (the first is the logo / `og:image`). 0 (default) off. */
  imageBudget?: number;
  /**
   * Observation identity, as a port: the host says what this listing is called (and what else it has
   * been called), and a document that names somebody else — or names no listing at all — is recorded
   * as evidence but can never grade the listing, become a content baseline, overwrite its name or
   * propose a correction. Off (no policy) leaves every observation and every grade exactly as before.
   */
  identity?: IdentityPolicy;
  actor?: string | null;
}

export interface CanonicalProfileProvider {
  readonly name: string;
  forOwner(ownerId: string): Promise<CanonicalProfile | null>;
}

export interface ImportOptions {
  /** Opaque owner from the identity port. Required: the kernel never guesses. */
  ownerId: string;
  type?: ListingType;
  claimState?: ClaimState;
  howWeKnow?: HowWeKnow;
  name?: string;
  tags?: string[];
  actor?: string | null;
  fetchMode?: FetchMode;
}

export interface ImportResult {
  listing: Listing;
  observation: Observation | null;
  health: HealthScore[];
  created: boolean;
  error: string | null;
}

export interface CheckSelector {
  ids?: string[];
  urls?: string[];
  ownerId?: string;
  all?: boolean;
  /**
   * Who is running the check, recorded on the `checked`/`drift`/`note` events it writes. Omitted or
   * `null` falls back to the engine's own `actor` — the same precedence `importUrls` keeps, so a
   * one-shot caller (a CLI invocation) can name itself without the engine's launch identity hiding it.
   */
  actor?: string | null;
}

export interface CheckResult {
  listing: Listing;
  observation: Observation | null;
  health: HealthScore[];
  drift: DriftReport | null;
  error: string | null;
  /**
   * Why this check recorded nothing, when the reason is a verdict about **which page this pin now
   * points at** rather than a failed fetch. `error` carries the kernel's sentence, and `observation`
   * is `null` because nothing was stored. A door must answer this as a conflict (REST 409), never as
   * an outage (502 `fetch_failed`), consistent with the import route.
   *
   * - `'listing_owned'` — the page answers under **another owner's** listing; grading it would write
   *   their facts into this row.
   * - `'listing_duplicate'` — the page answers under the **same owner's other** listing: one page
   *   held twice. No ownership line is crossed, but grading this row with that page would store that
   *   page's facts here, so it is refused for the same reason and reported apart from the first.
   */
  refusal?: 'listing_owned' | 'listing_duplicate';
}

export interface ListingSummary {
  listing: Listing;
  health: HealthScore[];
  drift: DriftReport | null;
  lastCheckedAt: string | null;
}

/** What a diff can be: a comparison, a baseline, or (via `null`) no listing at all. */
export interface DiffState {
  listing: Listing;
  report: DriftReport | null;
  /** `0` or `1` when there is no delta yet; `2` when `report` is a real comparison. */
  observations: number;
}

/**
 * Describe the difference between an unchecked listing and one with a single baseline observation.
 */
export function diffRefusal(observations: number): string {
  if (observations <= 0) return 'no observations yet — a diff needs two';
  return `${observations} observation${observations === 1 ? '' : 's'} so far — a baseline is not a delta`;
}

/**
 * A URL that is already pinned by a different owner. A listing's id is derived from its URL and a
 * listing has exactly one owner, so a second owner cannot import the same URL: the write would land
 * in the first owner's row, and every read (REST answers another owner's row 404, never 403) would
 * answer "not found" to the caller who was just told `201`. Measured through REST: owner B's import
 * answered 201, stored nothing of B's, appended B's observation to A's listing, and B's own `list`
 * came back empty. Refusing is the invariant the reads already enforce, now applied to the write.
 *
 * Refused, not shared: `capabilities/presence` mounts on more than one host, so tenancy is a fact of
 * the kernel, not a mode. The sentence never names the other owner — the CLI, which is single-owner,
 * adds that as a remedy of its own.
 */
export class ListingOwnedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListingOwnedError';
  }

  withContext(prefix: string): ListingOwnedError {
    return new ListingOwnedError(`${prefix}: ${this.message}`);
  }
}

/** The one sentence every door says about a URL pinned by another owner. */
export function listingOwnedRefusal(url: string): string {
  return `${redactUrl(url)} is already pinned by another owner — a listing has exactly one owner and its facts are theirs; pin a different URL, or import it as the owner who pinned it`;
}

/**
 * The one sentence every door says when a **check** discovers that the page its pin now answers
 * under is another owner's listing.
 *
 * Same rule as the import's `listingOwnedRefusal`, a different situation: nothing was typed here, so
 * there is nothing to re-pin — the site moved. Measured before this function existed: alice pinned
 * `http://x/old`; the site later answered `/old` with `302 → /new`, and bob had pinned `/new`. Alice's
 * `check` read bob's page, stored his title as her listing's facts and reported `drift:L1 P1 M1` —
 * as if her page had changed — and nothing on any door said whose page it was. The import refuses
 * this shape at pin time (`answeredAddresses`); a page that starts redirecting afterwards has to be
 * refused at check time, and the remedy is a person's: move the pin to the address the site serves,
 * or let the owner who holds it keep it.
 */
export function checkIdentityRefusal(listingUrl: string, answeredUrl: string): string {
  return `${redactUrl(listingUrl)} now answers at ${redactUrl(answeredUrl)}, which another owner has pinned — a listing has exactly one owner and its facts are theirs, so this check recorded nothing; pin this listing at the address the site now serves, or re-check it as the owner who holds that page`;
}

// An inconclusive ownership check must abort the operation. Treating it as a failed
// page fetch would still persist the page or append a note to the wrong timeline.
class OwnershipLookupError extends Error {
  constructor(cause: unknown) {
    super('Redirect ownership lookup failed. Retry when the listing store is available.', { cause });
    this.name = 'OwnershipLookupError';
  }
}

/**
 * A **check** discovered that the page its pin now answers under is the same owner's *other*
 * listing — the same page held twice.
 *
 * The import refuses to create this shape (a second spelling of a page folds into the row that holds
 * it, `answeredAddresses`), but nothing re-opens it when a site moves *after* both pins exist: measured
 * on the built CLI, alice imported `/old`, the site began answering `/old` with `302 → /new`, she
 * imported the address the site now serves — which is the one action
 * that reaches this state — and then her `check` of the stale row read `/new`'s page, stored
 * `facts.title "Alice New Page"` in the `/old` row and reported **`drift:L1 P0 M2 C1`**: a page
 * substitution dressed up as a page change on a row that no longer points at a page of its own.
 *
 * An ownership line is not crossed, so this is not `ListingOwnedError`; it is the other half of the
 * same invariant — **one page is one listing** — and it is refused, not graded, for the same reason:
 * writing one row's page into the other's facts is a false statement about both.
 */
export class ListingDuplicateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListingDuplicateError';
  }
}

/** The one sentence every door says when a check's page turns out to be the owner's other listing. */
export function checkDuplicateRefusal(listingUrl: string, answeredUrl: string): string {
  return `${redactUrl(listingUrl)} now answers at ${redactUrl(answeredUrl)}, which is your own listing — one page is one listing, so this check recorded nothing; these two rows are the same page, and grading this one with that one's page would store its facts here, so keep one listing for the page and retire the other`;
}

/**
 * The one sentence every door says when an **import** is refused because the URL it was asked to
 * import is pinned by the caller and the site now answers it from a page another owner holds.
 *
 * The check-time refusals (`checkIdentityRefusal`) are about a pin looking at a page that moved; this
 * is the same substitution on the write that re-observes a pin, and the caller *did* type this URL —
 * it is theirs — so the sentence names both addresses and puts the remedy in the caller's hands
 * without ever naming the other owner. Measured before the guard existed: alice pinned `/old`; the
 * site began answering `/old` with `302 → /new`; bob pinned `/new`; alice re-imported `/old` and her
 * row's stored facts became **bob's page** — `updated`, `error: null` on every door.
 */
export function importMovedRefusal(listingUrl: string, answeredUrl: string): string {
  return `${redactUrl(listingUrl)} now answers at ${redactUrl(answeredUrl)}, which another owner has pinned — a listing has exactly one owner and its facts are theirs, so this import recorded nothing; move this listing's pin to the address the site now serves, or re-import it as the owner who holds that page`;
}

/**
 * The one sentence every door says when an **import** is refused because the URL it was asked to
 * import is pinned by the caller and the site now answers it from the caller's *own* other listing.
 *
 * Same shape as `checkDuplicateRefusal`, on the re-import that re-observes a pin: measured before the
 * guard existed, alice's `/old` row took `/new`'s facts on a plain re-import, reported `updated`, and
 * nothing on any door said the two rows were one page.
 */
export function importDuplicateRefusal(listingUrl: string, answeredUrl: string): string {
  return `${redactUrl(listingUrl)} now answers at ${redactUrl(answeredUrl)}, which is your own listing — one page is one listing, so this import recorded nothing; these two rows are the same page, and re-importing this one with that one's page would store its facts here, so keep one listing for the page and retire the other`;
}




const STATUS_RANK: Record<ListingStatus, number> = {
  target: 0,
  verified: 1,
  applied: 2,
  in_review: 3,
  live: 4,
  rejected: 5,
  declined: 5,
  lapsed: 5,
};

/**
 * The engine orchestrates ports only: it never performs network I/O itself and
 * never reaches into an adopter's schema.
 */
export class PresenceEngine {
  private readonly options: PresenceEngineOptions;

  constructor(options: PresenceEngineOptions) {
    this.options = options;
  }

  private get now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  async init(): Promise<void> {
    await this.options.store.init();
  }

  async importUrls(urls: string[], options: ImportOptions): Promise<ImportResult[]> {
    // A type the kernel does not know is refused before anything is fetched or written, exactly like
    // a URL it cannot pin: `type` is a vocabulary word, and a typo must not become a stored row that
    // every profile silently grades as `other`.
    if (options.type !== undefined && !isListingType(options.type)) {
      throw new InvalidTypeError(typeRefusal(options.type));
    }
    // A URL the kernel cannot store is a usage error, not a fetch failure: it is checked for the
    // whole batch *before* anything is fetched or written, so one bad entry can never leave the
    // earlier half of the batch imported (the batch is all-or-nothing on URL validity).
    const pinnable = urls.map((raw, index) => {
      try {
        return normalizeUrl(raw);
      } catch (cause) {
        if (cause instanceof InvalidUrlError && urls.length > 1) {
          throw cause.withContext(`import entry ${index + 1} of ${urls.length}`);
        }
        throw cause;
      }
    });
    // A listing's identity is its URL and it has exactly one owner, so a URL already pinned by a
    // different owner cannot be imported: the row would be *that owner's*, and the caller would get a
    // 201 it cannot read back. Checked for the whole batch before anything is fetched or written,
    // exactly like an unpinnable URL — so a batch never half-imports before hitting the conflict.
    for (const [index, url] of pinnable.entries()) {
      const existing = await this.options.store.findListingByUrl(url);
      if (existing && existing.ownerId !== options.ownerId) {
        const refusal = listingOwnedRefusal(url);
        throw pinnable.length > 1
          ? new ListingOwnedError(refusal).withContext(`import entry ${index + 1} of ${pinnable.length}`)
          : new ListingOwnedError(refusal);
      }
    }
    const results: ImportResult[] = [];
    for (const url of pinnable) {
      results.push(await this.importOne(url, options));
    }
    return results;
  }

  private async importOne(rawUrl: string, options: ImportOptions): Promise<ImportResult> {
    const url = normalizeUrl(rawUrl);
    const existing = await this.options.store.findListingByUrl(url);
    // Backstop for the one-row path: `importUrls` refuses the whole batch first, but a store that
    // changed between that check and this write (two processes on one fs dir) must not receive a
    // row it never could have created.
    if (existing && existing.ownerId !== options.ownerId) {
      throw new ListingOwnedError(listingOwnedRefusal(url));
    }
    const timestamp = this.now.toISOString();
    let listing: Listing = existing ? { ...existing } : {
      id: listingIdFor(url),
      url,
      type: options.type ?? guessListingType(url),
      name: options.name ?? null,
      ownerId: options.ownerId,
      claimState: options.claimState ?? 'claimable',
      status: 'target',
      howWeKnow: options.howWeKnow ?? 'imported',
      programUrl: null,
      lastCheckedAt: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      tags: options.tags ?? [],
    };
    this.applyImportOptions(listing, options);

    let created = !existing;
    let observation: Observation | null = null;
    let health: HealthScore[] = [];
    let error: string | null = null;
    try {
      observation = await this.observe(listing, options.fetchMode ?? this.options.fetchMode ?? 'third-party');
      // The first held hop can belong to this owner while a later hop belongs to
      // somebody else. Verify all addresses before deciding which row can receive facts.
      const held = await this.answeredRows(observation, listing);
      const foreign = held.find((row) => row.ownerId !== options.ownerId);
      if (foreign) {
        throw new ListingOwnedError(existing
          ? importMovedRefusal(listing.url, foreign.url)
          : listingOwnedRefusal(foreign.url));
      }
      const [match, other] = held;
      if (match) {
        if (existing) throw new ListingDuplicateError(importDuplicateRefusal(listing.url, match.url));
        if (other) throw new ListingDuplicateError(importDuplicateRefusal(match.url, other.url));
        // Only a fresh spelling with a single matching pin can reuse that listing.
        listing = { ...match };
        this.applyImportOptions(listing, options);
        observation = { ...observation, listingId: listing.id };
        created = false;
      }
      listing.lastCheckedAt = observation.fetchedAt;
      if (namesListing(observation)) {
        if (listing.status === 'target') listing.status = 'verified';
      } else if (observation.httpStatus >= 400 && !isAccessRefused(observation.httpStatus)) {
        // A refusal is a state (`blocked`), not a failed import: the surface exists, we were not let in.
        // The sentence names where the status came from: an import error is the first thing a reader
        // sees, and for a pin that redirects `HTTP 404` names the live pin as the dead URL.
        error =
          redirectChainDetail(listing.url, observation, observation.httpStatus) ??
          `HTTP ${observation.httpStatus}`;
      }
      // A listing's name comes from a page that actually loaded *and* is this listing: a 404's
      // "Page Not Found" is not a name, and neither is another company's profile.
      if (!listing.name && namesListing(observation)) {
        listing.name = observation.facts.name ?? observation.facts.title ?? null;
      }
      health = await this.healthFor(listing, observation, null);
    } catch (cause) {
      // An ownership refusal is a verdict about the write, not a failure to read the page: it must
      // reach the caller instead of becoming a `note` event on a row that was never written. The
      // duplicate refusal is the same verdict with nobody else involved.
      if (cause instanceof OwnershipLookupError || cause instanceof ListingOwnedError || cause instanceof ListingDuplicateError) throw cause;
      error = cause instanceof Error ? cause.message : String(cause);
    }
    listing.updatedAt = this.now.toISOString();
    await this.options.store.putListing(listing);

    if (observation) {
      await this.options.store.appendObservation(observation);
      await this.options.store.appendHealthScores(health);
      // A refused page has no readable facts: comparing it to the last observation would report the
      // whole listing as "removed", which is the opposite of what happened.
      const previous = isAccessRefused(observation.httpStatus)
        ? null
        : await this.previousBefore(listing.id, observation.id);
      const drift = previous
        ? buildDriftReport(listing, previous, observation, {
            contentBaseline: await this.contentBaseline(listing.id, observation.id),
          })
        : null;
      await this.options.store.appendEvent({
        id: eventId(),
        listingId: listing.id,
        at: observation.fetchedAt,
        type: created ? 'imported' : 'checked',
        actor: options.actor ?? this.options.actor ?? null,
        data: {
          url: listing.url,
          httpStatus: observation.httpStatus,
          health: health.map((score) => ({ axis: score.axis, status: score.status, score: score.score })),
          drift: drift ? drift.counts : null,
          ...(observation.noContent
            ? { noContent: `HTTP ${observation.httpStatus}: the response carried no content, so nothing about the page was graded` }
            : {}),
          ...identityNote(observation),
        },
      });
      if (drift && Object.values(drift.counts).some((count) => count > 0)) {
        await this.options.store.appendEvent({
          id: eventId(),
          listingId: listing.id,
          at: observation.fetchedAt,
          type: 'drift',
          actor: options.actor ?? this.options.actor ?? null,
          data: { counts: drift.counts, changes: drift.changes },
        });
      }
    } else {
      await this.options.store.appendEvent({
        id: eventId(),
        listingId: listing.id,
        at: this.now.toISOString(),
        type: 'note',
        actor: options.actor ?? this.options.actor ?? null,
        data: { error: error ?? 'unknown error', reason: failureReason(error) },
      });
    }

    return { listing, observation, health, created, error };
  }

  /**
   * The import options are an override, not a hint used only when the row is new: correcting a wrong
   * type or name is exactly the case a reader re-imports for. Applied to the seed row, and again to
   * the row the page turned out to already be pinned as, so both spellings obey the same flags.
   */
  private applyImportOptions(listing: Listing, options: ImportOptions): void {
    if (options.name) listing.name = options.name;
    if (options.type) listing.type = options.type;
    if (options.tags?.length) listing.tags = [...new Set([...listing.tags, ...options.tags])];
  }

  /**
   * The rows that hold one of the addresses this request answered under, other than the listing
   * being checked — i.e. the other listings that are this same page. `[]` when every answered
   * address is unpinned or is this listing's own.
   *
   * One page is one listing, and that has two ways to be broken: somebody else holds it (an
   * ownership verdict, `ListingOwnedError`) or the **same owner** holds it twice (`ListingDuplicateError`
   * — reached by following the other owner-conflict refusal's own advice and pinning the address the
   * site moved to). Both have to be refused before anything is written; only the sentence differs.
   */
  private async answeredRows(observation: Observation, listing: Listing): Promise<Listing[]> {
    const rows: Listing[] = [];
    for (const address of answeredAddresses(observation)) {
      let found: Listing | null;
      try {
        found = await this.options.store.findListingByUrl(address);
      } catch (cause) {
        throw new OwnershipLookupError(cause);
      }
      if (found && found.id !== listing.id && !rows.some((row) => row.id === found.id)) rows.push(found);
    }
    return rows;
  }

  async check(selector: CheckSelector): Promise<CheckResult[]> {
    const listings = await this.resolve(selector);
    const results: CheckResult[] = [];
    for (const listing of listings) {
      results.push(await this.checkOne(listing, selector.actor));
    }
    return results;
  }

  private async checkOne(listing: Listing, actor?: string | null): Promise<CheckResult> {
    const eventActor = actor ?? this.options.actor ?? null;
    const previous = await this.options.store.latestObservation(listing.id);
    let observation: Observation | null = null;
    let health: HealthScore[] = [];
    let drift: DriftReport | null = null;
    let error: string | null = null;
    let refusal: 'listing_owned' | 'listing_duplicate' | undefined;
    try {
      observation = await this.observe(listing, this.options.fetchMode ?? 'third-party');
      // Refusals first: a page has one owner, and a pin's identity is the URL a caller
      // typed while a page answers under every address in its redirect chain. If the page this check
      // just read is another owner's listing, grading it would write their facts into this row
      // (measured: bob's title stored as alice's, drift reported as alice's page changing) — so the
      // check is refused before anything is written, the same rule the import applies at pin time. If
      // it is the same owner's *other* row, the same substitution happens with nobody else involved
      // (measured: alice's stale row took the new page's title and reported `drift:M2`), so it is
      // refused too, under its own class so a door can tell "somebody else has this page" from "I have
      // this page twice". This runs before the baseline, drift or health are read: a refused check
      // writes nothing, so it must not first compare the other page with this row's content baseline.
      const held = await this.answeredRows(observation, listing);
      const ownedElsewhere = held.find((row) => row.ownerId !== listing.ownerId);
      if (ownedElsewhere) throw new ListingOwnedError(checkIdentityRefusal(listing.url, ownedElsewhere.url));
      const duplicate = held[0];
      if (duplicate) throw new ListingDuplicateError(checkDuplicateRefusal(listing.url, duplicate.url));
      // Read the content baseline before the new observation is appended: it is the newest earlier
      // observation that served a document.
      const contentBaseline = await this.contentBaseline(listing.id);
      drift = isAccessRefused(observation.httpStatus)
        ? null
        : buildDriftReport(listing, previous, observation, { contentBaseline });
      health = await this.healthFor(listing, observation, previous, contentBaseline);
      listing.lastCheckedAt = observation.fetchedAt;
      if (!listing.name && namesListing(observation)) {
        listing.name = observation.facts.name ?? listing.name;
      }
      listing.updatedAt = this.now.toISOString();
      await this.options.store.putListing(listing);
      await this.options.store.appendObservation(observation);
      await this.options.store.appendHealthScores(health);
      await this.options.store.appendEvent({
        id: eventId(),
        listingId: listing.id,
        at: observation.fetchedAt,
        type: 'checked',
        actor: eventActor,
        data: {
          url: listing.url,
          httpStatus: observation.httpStatus,
          health: health.map((score) => ({ axis: score.axis, status: score.status, score: score.score })),
          drift: drift ? drift.counts : null,
          ...(drift ? {} : { driftSkipped: 'page not readable; nothing to compare' }),
          ...(observation.noContent
            ? { noContent: `HTTP ${observation.httpStatus}: the response carried no content, so nothing about the page was graded` }
            : {}),
          ...identityNote(observation),
        },
      });
      if (drift && Object.values(drift.counts).some((count) => count > 0)) {
        await this.options.store.appendEvent({
          id: eventId(),
          listingId: listing.id,
          at: observation.fetchedAt,
          type: 'drift',
          actor: eventActor,
          data: { counts: drift.counts, changes: drift.changes },
        });
      }
    } catch (cause) {
      if (cause instanceof OwnershipLookupError) throw cause;
      if (cause instanceof ListingOwnedError) {
        refusal = 'listing_owned';
        // Nothing was recorded, and the fetched page is not this listing's: report it as absent so a
        // door cannot read the observation as a stored one (`error && !observation` is the shape every
        // door already uses for "this check wrote nothing").
        observation = null;
      } else if (cause instanceof ListingDuplicateError) {
        refusal = 'listing_duplicate';
        observation = null;
      }
      error = cause instanceof Error ? cause.message : String(cause);
      await this.options.store.appendEvent({
        id: eventId(),
        listingId: listing.id,
        at: this.now.toISOString(),
        type: 'note',
        actor: eventActor,
        data: { error, url: listing.url, reason: refusal ? refusal.replace('_', '-') : failureReason(error) },
      });
    }
    return { listing, observation, health, drift, error, ...(refusal ? { refusal } : {}) };
  }

  /**
   * A diff needs two observations, and every door has to be able to say which of the three states a
   * caller is in. `diff()` folds "no such listing" and "one baseline" into the same `null` — which
   * is right for a comparison and wrong for a message — so this answers with the listing and how
   * many observations the store holds (0 or 1 when there is no delta yet, 2 when there is).
   * `null` means there is no listing at all.
   */
  async diffState(listingIdOrUrl: string): Promise<DiffState | null> {
    const listing = await this.resolveOne(listingIdOrUrl);
    if (!listing) return null;
    const latest = await this.options.store.latestObservation(listing.id);
    const previous = await this.options.store.previousObservation(listing.id);
    if (!latest || !previous) {
      const held = await this.options.store.listObservations(listing.id, 2);
      return { listing, report: null, observations: held.length };
    }
    return {
      listing,
      report: buildDriftReport(listing, previous, latest, {
        contentBaseline: await this.contentBaseline(listing.id, latest.id),
      }),
      observations: 2,
    };
  }

  /** Diff the latest two observations this store holds for a listing. */
  async diff(listingIdOrUrl: string): Promise<DriftReport | null> {
    const listing = await this.resolveOne(listingIdOrUrl);
    if (!listing) return null;
    const latest = await this.options.store.latestObservation(listing.id);
    const previous = await this.options.store.previousObservation(listing.id);
    // One observation is a baseline, not a delta: never invent a diff.
    if (!latest || !previous) return null;
    // The same content baseline the check used: after a failed read, the last observation that read a
    // document, so a persisted diff does not report the restored page as changed.
    return buildDriftReport(listing, previous, latest, {
      contentBaseline: await this.contentBaseline(listing.id, latest.id),
    });
  }

  async list(filter: ListingFilter = {}): Promise<ListingSummary[]> {
    const listings = await this.options.store.listListings(filter);
    const summaries: ListingSummary[] = [];
    for (const listing of listings) {
      const health = await this.options.store.latestHealth(listing.id);
      const latest = await this.options.store.latestObservation(listing.id);
      const previous = await this.options.store.previousObservation(listing.id);
      summaries.push({
        listing,
        health,
        drift:
          latest && previous
            ? buildDriftReport(listing, previous, latest, {
                contentBaseline: await this.contentBaseline(listing.id, latest.id),
              })
            : null,
        lastCheckedAt: listing.lastCheckedAt,
      });
    }
    return summaries;
  }

  async detail(listingIdOrUrl: string): Promise<{
    listing: Listing;
    health: HealthScore[];
    observations: Observation[];
    events: ListingEventLike[];
  } | null> {
    const listing = await this.resolveOne(listingIdOrUrl);
    if (!listing) return null;
    return {
      listing,
      health: await this.options.store.latestHealth(listing.id),
      observations: await this.options.store.listObservations(listing.id, 10),
      events: await this.options.store.listEvents(listing.id, 20),
    };
  }

  async transition(listingIdOrUrl: string, to: ListingStatus, actor?: string | null): Promise<Listing> {
    const listing = await this.resolveOne(listingIdOrUrl);
    if (!listing) throw new Error(`listing not found: ${listingIdOrUrl}`);
    const result = canTransition(listing.status, to);
    if (!result.ok) throw new Error(result.reason);
    if (STATUS_RANK[to] < STATUS_RANK[listing.status] && to !== 'rejected' && to !== 'declined') {
      // Recorded for the feed: a listing that moves backwards needs a reason.
    }
    const from = listing.status;
    listing.status = to;
    listing.updatedAt = this.now.toISOString();
    await this.options.store.putListing(listing);
    await this.options.store.appendEvent({
      id: eventId(),
      listingId: listing.id,
      at: listing.updatedAt,
      type: 'status_changed',
      actor: actor ?? this.options.actor ?? null,
      data: { from, to },
    });
    return listing;
  }

  async resolveOne(listingIdOrUrl: string): Promise<Listing | null> {
    const byId = await this.options.store.getListing(listingIdOrUrl);
    if (byId) return byId;
    try {
      return await this.options.store.findListingByUrl(normalizeUrl(listingIdOrUrl));
    } catch {
      return null;
    }
  }

  /**
   * `resolveOne`, scoped to one owner. A row that belongs to someone else is **not found** — never
   * "forbidden" — because an owner is part of a listing's identity, and a door that answers
   * differently tells the caller the row exists. Every surface resolves a per-listing verb through
   * this: REST and MCP enforced it by hand, and the CLI's `show`/`diff`/`check` forgot, so another
   * owner's facts were printed and another owner's row was re-checked and written to.
   */
  async ownedListing(ownerId: string, listingIdOrUrl: string): Promise<Listing | null> {
    const listing = await this.resolveOne(listingIdOrUrl);
    return listing && listing.ownerId === ownerId ? listing : null;
  }

  private async resolve(selector: CheckSelector): Promise<Listing[]> {
    if (selector.ids?.length || selector.urls?.length) {
      const out: Listing[] = [];
      const mine = (listing: Listing | null): Listing | null =>
        listing && (!selector.ownerId || listing.ownerId === selector.ownerId) ? listing : null;
      for (const id of selector.ids ?? []) {
        const listing = mine(await this.options.store.getListing(id));
        if (listing) out.push(listing);
      }
      for (const url of selector.urls ?? []) {
        const found = mine(await this.options.store.findListingByUrl(normalizeUrl(url)));
        if (found) out.push(found);
      }
      return out;
    }
    const listings = await this.options.store.listListings(
      selector.ownerId ? { ownerId: selector.ownerId } : {},
    );
    return selector.all ? listings : listings.filter((listing) => listing.lastCheckedAt === null);
  }

  private async observe(listing: Listing, mode: FetchMode): Promise<Observation> {
    const response = await this.options.fetcher.fetch({ url: listing.url, mode });
    // A 204 / 205 carries no representation, so nothing on the wire is the document — even when bytes
    // arrived. Extracting them would name the listing from markup the status says is not the page.
    const noContent = isNoContentStatus(response.status);
    const facts = extractFacts(noContent ? '' : response.body, response.finalUrl || listing.url);
    const observation: Observation = {
      id: `obs_${this.now.getTime().toString(36)}_${randomUUID().slice(0, 8)}`,
      listingId: listing.id,
      url: listing.url,
      fetchedAt: response.fetchedAt,
      httpStatus: response.status,
      contentType: response.headers['content-type'] ?? null,
      bytes: response.bytes,
      contentHash: contentHash(noContent ? '' : response.body),
      facts,
      ...(noContent ? { noContent: true } : {}),
      fetch: {
        mode,
        finalUrl: response.finalUrl,
        attempts: response.attempts,
        redirects: response.redirects,
        durationMs: response.durationMs,
        userAgent: response.userAgent ?? this.options.userAgent ?? '',
        respectRobots: mode === 'third-party',
        ...(response.charset ? { charset: response.charset } : {}),
      },
      snapshotId: null,
      rawHtml: this.options.storeSnapshots && !noContent ? response.body : null,
    };
    // Identity is asked of a document that answered: a refusal, an error page or a no-content
    // response has no document for a policy to read, and its verdict would be about a page that was
    // never served. One policy, asked once per observation, recorded on the observation for review.
    const policy = this.options.identity;
    if (policy && servesContent(observation) && !nonHtmlContentType(observation)) {
      const identity = await this.assessIdentity(listing, observation, policy);
      if (identity) observation.identity = identity;
    }
    return observation;
  }

  /**
   * Ask the host's policy what this listing is called, then judge the document against that answer.
   * A policy that throws is a policy that could not answer: the document is recorded as `unknown`
   * (never confirmed), so an outage in the host's own facts cannot certify a page it never read.
   */
  private async assessIdentity(
    listing: Listing,
    observation: Observation,
    policy: IdentityPolicy,
  ): Promise<ObservationIdentity | null> {
    let expectation: IdentityExpectation | null = null;
    try {
      expectation = await policy.expectation(listing);
    } catch (cause) {
      return {
        verdict: 'unknown',
        policy: policy.name,
        reason: `the identity policy could not say what this listing is called (${cause instanceof Error ? cause.message : String(cause)}), so the page cannot be confirmed as it`,
        matched: null,
        seen: observation.facts.name,
        evidence: { policy: policy.name, error: true },
      };
    }
    if (!expectation) return null;
    return judgeIdentity({ expectation, facts: observation.facts, policy: policy.name });
  }

  private async healthFor(
    listing: Listing,
    observation: Observation,
    previous: Observation | null,
    contentBaseline: Observation | null = null,
  ): Promise<HealthScore[]> {
    const [approved, rules, performance, resolved, assetResult, canonical] = await Promise.all([
      this.approvedFacts(listing.ownerId),
      this.programRules(listing),
      this.performanceSample(listing),
      this.resolveLinks(listing, observation),
      this.resolveAssets(listing, observation),
      this.canonicalFor(listing),
    ]);
    return computeHealth({
      listing,
      observation,
      previous,
      contentBaseline,
      approved,
      rules,
      performance,
      links: resolved ? resolved.checked : null,
      linksUncheckable: resolved ? resolved.uncheckable : [],
      linksUnchecked: resolved ? resolved.unchecked : [],
      assets: assetResult ? assetResult.assets : null,
      assetsUnchecked: assetResult ? assetResult.unchecked : [],
      canonical,
      now: this.options.now,
    });
  }

  /**
   * Resolve a bounded sample of outbound links, if a checker and a budget were configured.
   * Every resolved link is a real request, so the budget is explicit and defaults to zero.
   *
   * The page's own addresses are not outbound links: a nav "Home" that points at the page being
   * checked is not a target to resolve, and spending a budget slot on it both re-fetches the page
   * and can hide a genuinely dead link behind the sample. `[]` (checker configured, nothing
   * outbound) is distinct from `null` (no checker, check not applicable).
   */
  private async resolveLinks(
    listing: Listing,
    observation: Observation,
  ): Promise<{ checked: LinkResolution[]; uncheckable: string[]; unchecked: string[] } | null> {
    const checker = this.options.linkChecker;
    const budget = this.options.linkBudget ?? 0;
    if (!checker || budget <= 0) return null;
    const scope = this.options.linkScope ?? 'same-host';
    const pinnedHost = safeHost(listing.url);
    const self = selfIdentities(observation);
    // The checker speaks HTTP. A `ftp:` (or `file:`, `sftp:` …) link is a real fact about the page
    // but not a target this check can resolve, so it is kept out of the budget and reported
    // separately — spending a slot on it hides a dead HTTP link behind it and calls it "unreachable".
    const outbound = observation.facts.links.filter(
      (link) => !self.has(urlIdentity(link)) && (scope === 'all' || safeHost(link) === pinnedHost),
    );
    const uncheckable = outbound.filter((link) => !isPinnableUrl(link));
    const checkable = outbound.filter((link) => isPinnableUrl(link));
    const candidates = checkable.slice(0, budget);
    if (candidates.length === 0) return { checked: [], uncheckable, unchecked: [] };
    try {
      const checked = await checker.check(candidates, { maxUrls: budget });
      // A link the budget (or a checker that answered fewer URLs) left unread is not resolved: it is
      // named beside the result so a sample of a page is never reported as the page. Measured before
      // this: four outbound links with one 404 and `--check-links 2` read `content: healthy (100)`,
      // `2 outbound link(s) resolved`, and the dead link was never requested.
      const answered = new Set(checked.map((link) => link.url));
      const unchecked = checkable.filter((url) => !answered.has(url));
      return { checked, uncheckable, unchecked };
    } catch {
      // A checker that fails is an unavailable check, not a passing one.
      return {
        checked: candidates.map((url) => ({
          url,
          status: null,
          // The checker threw, so nothing was learned about any of these links. Marking them
          // `ok: false` would report an outage in the checker as a dead link on the page.
          ok: null as boolean | null,
          reason: 'checker-failed' as const,
          error: 'link check failed',
        })),
        uncheckable,
        // Nothing past the budget was read either; it was never going to be, and the checker's
        // failure is the thing to report.
        unchecked: [],
      };
    }
  }

  /**
   * Measure a bounded sample of the page's images, if a probe and a budget were configured.
   * Every probe is a real request, so the budget is explicit and defaults to zero — and `null`
   * (no probe) is distinct from `[]` (a probe ran and the page has no image to read), so the asset
   * spec can say which one it is in.
   *
   * The candidates are the page's own image URLs, deduped and HTTP-only: a `data:` URI is not an
   * asset anyone can hand to a program, and a relative URL was already resolved against the
   * document base at extraction time.
   */
  private async resolveAssets(
    listing: Listing,
    observation: Observation,
  ): Promise<{ assets: ImageAsset[]; unchecked: string[] } | null> {
    const probe = this.options.imageProbe;
    const budget = this.options.imageBudget ?? 0;
    if (!probe || budget <= 0) return null;
    const all = [...new Set(observation.facts.images.filter((url) => isPinnableUrl(url)))];
    const candidates = all.slice(0, budget);
    // What the budget left unread is part of the answer: a sample is not the page.
    const unchecked = all.slice(candidates.length);
    try {
      const assets = await probe.probe(candidates, { maxUrls: budget });
      const answered = new Set(assets.map((asset) => asset.url));
      for (const url of candidates) if (!answered.has(url)) unchecked.push(url);
      return { assets, unchecked };
    } catch {
      // A probe that fails is an unavailable measurement, not a page with a broken logo.
      const assets = candidates.map((url) => ({
        url,
        status: null,
        ok: null as boolean | null,
        width: null,
        height: null,
        format: null,
        reason: 'probe-failed' as const,
        error: 'image probe failed',
      }));
      return { assets, unchecked };
    }
  }

  private readonly canonicalCache = new Map<string, CanonicalProfile | null>();

  /** Identity + the listing's place, combined into the rules this listing is graded against. */
  private async canonicalFor(listing: Listing) {
    const provider = this.options.canonicalProfile;
    if (!provider) return null;
    if (!this.canonicalCache.has(listing.ownerId)) {
      this.canonicalCache.set(listing.ownerId, await provider.forOwner(listing.ownerId));
    }
    const profile = this.canonicalCache.get(listing.ownerId) ?? null;
    return profile ? effectiveCanonical(profile, listing) : null;
  }

  private readonly approvedCache = new Map<string, ListingFact | null>();

  private async approvedFacts(ownerId: string): Promise<ListingFact | null> {
    if (!this.options.approvedFacts) return null;
    if (!this.approvedCache.has(ownerId)) {
      this.approvedCache.set(ownerId, await this.options.approvedFacts.forOwner(ownerId));
    }
    return this.approvedCache.get(ownerId) ?? null;
  }

  private async programRules(listing: Listing): Promise<ProgramRules | null> {
    if (!this.options.programRules) return null;
    return this.options.programRules.forListing(listing);
  }

  private async performanceSample(listing: Listing) {
    if (!this.options.performance) return null;
    return this.options.performance.sample(listing);
  }

  private async previousBefore(listingId: string, observationId: string): Promise<Observation | null> {
    const observations = await this.options.store.listObservations(listingId, 5);
    const index = observations.findIndex((item) => item.id === observationId);
    if (index > 0) return observations[index - 1] ?? null;
    const previous = observations.filter((item) => item.id !== observationId);
    return previous.length ? (previous[previous.length - 1] as Observation) : null;
  }

  /**
   * The observation a content comparison must use: the newest one that actually read a document.
   *
   * The immediate predecessor is not good enough after a failed read. `200 → 403 → identical 200` used to
   * report the real page's name, title, description and claims as changed, because the restored check
   * compared with the refused observation (an empty fact set, or an error shell). Liveness still comes
   * from the immediate predecessor — a recovery is a real event — but content is compared with the last
   * check that served a document, so only an actual correction is content drift.
   *
   * The scan widens when a run of unreadable checks is longer than the first page of observations, and
   * returns `null` when the listing has never had a readable check: then this observation is the
   * baseline, not a delta.
   */
  private async contentBaseline(listingId: string, excludeId?: string): Promise<Observation | null> {
    let limit = 20;
    for (;;) {
      const held = await this.options.store.listObservations(listingId, limit);
      for (let index = held.length - 1; index >= 0; index -= 1) {
        const candidate = held[index];
        if (!candidate || candidate.id === excludeId) continue;
        if (servesContent(candidate)) return candidate;
      }
      if (held.length < limit || limit >= 2000) return null;
      limit *= 4;
    }
  }
}

interface ListingEventLike {
  id: string;
  listingId: string;
  at: string;
  type: string;
  actor: string | null;
  data: Record<string, unknown>;
}

export function eventId(): string {
  return `evt_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
}

/** 2xx *with a document*: a 204 answers, but it establishes nothing and verifies no target. */
function isReadable(observation: Observation): boolean {
  return observation.httpStatus >= 200 && observation.httpStatus < 300 && observation.noContent !== true;
}

/**
 * A page that loaded *and* was not ruled out by the identity policy. Naming a listing, marking it
 * verified, or replacing its facts from a page that names another company — or names no listing at
 * all — writes somebody else's words into the host's record. Measured before this existed: a URL that
 * fell back to a generic shell re-imported `updated` with the shell's title as the listing's name.
 */
function namesListing(observation: Observation): boolean {
  return isReadable(observation) && !identityBlocksFacts(observation.identity);
}

/**
 * The identity verdict on the event, when there is one: a reviewer reading the listing's timeline
 * sees why a check collected evidence without grading it, in the same words the health row uses.
 */
function identityNote(observation: Observation): Record<string, unknown> {
  const identity = observation.identity;
  if (!identity) return {};
  return {
    identity: { verdict: identity.verdict, policy: identity.policy, reason: identity.reason, seen: identity.seen },
  };
}

function safeHost(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * A pin is a URL; the shape is a guess until a provider says otherwise.
 *
 * Segment-aware on purpose: matching `/partner` as a substring missed `/technology-partners`,
 * `/become-a-partner`, `/isv-partners` and `/partnernetwork`, which are exactly the solution-partner
 * shapes this product exists for (§3). Tokens are split on `-`, `_`, `.` and file extensions, and a
 * token *starting with* `partner` counts (`partner`, `partners`, `partnership`, `partnernetwork`).
 *
 * Docs-shaped paths (`/blog`, `/resources`, `/docs`, `/news`, …) only get marketplace-style matches:
 * an article titled "partnering with X" is not a partner listing.
 */
const CONTENT_PREFIXES = new Set([
  'blog', 'blogs', 'news', 'resources', 'resource', 'docs', 'documentation', 'learn', 'library',
  'insights', 'stories', 'customers', 'case-studies', 'webinars', 'events', 'guides',
]);

const HOST_NOISE = new Set(['www', 'com', 'net', 'org', 'io', 'co', 'dev', 'ai', 'so', 'app', 'cloud', 'tech', 'site', 'us', 'uk']);

/** Path first (most specific), then the host, because some directories live at the apex (`apps.shopify.com`). */
const PATH_RULES: Array<[ListingType, (token: string) => boolean]> = [
  ['partner_directory', (t) => t.startsWith('partner')],
  ['marketplace', (t) => t === 'marketplace' || t === 'marketplaces' || t === 'app' || t === 'apps' || t === 'integration' || t === 'integrations'],
  ['app_store', (t) => t === 'store' || t === 'stores' || t === 'appstore' || t === 'webstore'],
  ['review_site', (t) => t === 'review' || t === 'reviews' || t === 'rating' || t === 'ratings'],
  ['industry_directory', (t) => t === 'directory' || t === 'directories'],
];

const HOST_RULES: Array<[ListingType, (token: string) => boolean]> = [
  ['marketplace', (t) => t === 'marketplace' || t === 'markets' || t === 'apps'],
  ['app_store', (t) => t === 'store' || t === 'appstore'],
  ['partner_directory', (t) => t.startsWith('partner')],
  ['review_site', (t) => t === 'review' || t === 'reviews' || t === 'trustradius'],
  ['industry_directory', (t) => t === 'directory' || t === 'directories'],
];

export function guessListingType(url: string): ListingType {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'other';
  }
  const segments = parsed.pathname
    .toLowerCase()
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.replace(/\.(html?|php|aspx?)$/, ''));
  const pathTokens = segments.flatMap((segment) => segment.split(/[-_.]+/).filter(Boolean));
  const contentShaped = CONTENT_PREFIXES.has(segments[0] ?? '');

  // A documentation or article path is never itself a listing: only the host can make it a directory.
  if (!contentShaped) {
    for (const [type, matches] of PATH_RULES) {
      if (pathTokens.some(matches)) return type;
    }
  }

  const hostTokens = parsed.host
    .toLowerCase()
    .replace(/^www\./, '')
    .split(/[-_.]/)
    .filter((token) => token && !HOST_NOISE.has(token));
  for (const [type, matches] of HOST_RULES) {
    if (hostTokens.some(matches)) return type;
  }
  return 'other';
}

/**
 * Why a fetch produced no observation. `policy-blocked` is deliberately separate from a transport
 * failure: robots.txt said no, which is a state of the relationship, not a broken page.
 */
export function failureReason(error: string | null): string {
  if (!error) return 'unknown';
  if (/blocked by robots/i.test(error)) return 'policy-blocked';
  if (/429 Too Many/i.test(error)) return 'rate-limited';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(error)) return 'dns-failure';
  if (/CERT|SSL|TLS/i.test(error)) return 'tls-failure';
  if (/ECONNREFUSED|ECONNRESET|socket hang up/i.test(error)) return 'connection-failure';
  if (/timeout|timed out|abort/i.test(error)) return 'timeout';
  return 'fetch-failed';
}
