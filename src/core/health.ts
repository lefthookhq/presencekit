import { sameUrl } from './extract.js';
import { REASON_FAMILY, assertHonestChecks } from './honesty.js';
import { identityBlocksFacts } from './identity.js';
import { diffFacts } from './drift.js';
import { profileFor, rulesFor } from './profiles.js';
import type { EffectiveCanonical } from './canonical.js';
import type {
  CheckReason,
  HealthAxis,
  HealthCheck,
  HealthScore,
  HealthStatus,
  IdentityVerdict,
  ImageAsset,
  LinkResolution,
  Listing,
  ListingFact,
  ListingFacts,
  Observation,
  ObservationIdentity,
  PerformanceSample,
  ProgramRules,
} from './types.js';

/**
 * The defaults used to be one directory-shaped profile for every surface; they are now chosen per
 * `ListingType` (see `src/core/profiles.ts`). This constant remains the partner-directory profile
 * for callers that imported it, but new code should ask `profileFor(listing.type)`.
 */
export const DEFAULT_RULES: ProgramRules = profileFor('partner_directory');

/** A page with a ten-character meta description is not a readable listing, whatever the program asks. */
export const READABILITY_FLOOR = 40;

export interface HealthContext {
  listing: Listing;
  observation: Observation;
  previous?: Observation | null;
  /**
   * The observation a content comparison may use. `previous` is the immediate predecessor, which after a
   * refused or unreadable check served no document; `contentBaseline` is the last observation that did.
   * Absent or `null` means there is no readable predecessor — the current check is the baseline.
   */
  contentBaseline?: Observation | null;
  /**
   * The host policy's verdict on whether this document is this listing. Absent when no policy is
   * configured, and then no row is emitted: identity is an opt-in extension, and a kit without a
   * policy grades exactly as it did before.
   */
  identity?: ObservationIdentity | null;
  rules?: ProgramRules | null;
  approved?: ListingFact | null;
  performance?: PerformanceSample | null;
  /** Resolved outbound links, when a LinkChecker ran. `null`/absent means the check is inapplicable. */
  links?: LinkResolution[] | null;
  /**
   * Outbound links the HTTP checker cannot resolve (a `ftp:`/`file:`/`sftp:` target). They are not
   * broken — they were never checkable — so they are reported beside `links`, never inside it.
   */
  linksUncheckable?: string[];
  /**
   * Outbound links the budget (or a checker that answered fewer URLs) left unread. They were never
   * requested, so they are named beside the result rather than reported as resolved.
   */
  linksUnchecked?: string[];
  /**
   * The page's images, as *assets*: did each answer, and how big is it? Present only when an
   * `ImageProbe` ran. Absent means the images were never fetched, so a declared logo minimum
   * cannot be verified — the row says `ok: null`, never a pass.
   */
  assets?: ImageAsset[] | null;
  /**
   * Image URLs the budget (or a probe that answered fewer than asked) left unread. They are not
   * missing assets — they were never looked at — so a spec cannot be certified from the sample.
   */
  assetsUnchecked?: string[];
  /**
   * The canonical profile resolved for this listing's place. When present it decides the required
   * fields, the copy target and the claims a surface must not receive; `rules` still wins, because
   * a program rule is the surface's own statement about itself.
   */
  canonical?: EffectiveCanonical | null;
  now?: () => Date;
}

/* ------------------------------------------------------------------ helpers */

function factField(facts: ListingFacts, field: string): unknown {
  switch (field) {
    case 'name':
      return facts.name;
    case 'title':
      return facts.title;
    case 'description':
      return facts.description;
    case 'canonical':
      return facts.canonical;
    case 'categories':
      return facts.categories.length ? facts.categories : null;
    case 'links':
      return facts.links.length ? facts.links : null;
    case 'images':
      return facts.images.length ? facts.images : null;
    case 'headings':
      return facts.headings.length ? facts.headings : null;
    case 'jsonLd':
      return facts.jsonLdTypes.length ? facts.jsonLdTypes : null;
    default:
      return null;
  }
}

function present(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

function tokenSimilarity(a: string, b: string): number {
  const words = (input: string) =>
    new Set(
      input
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length > 2),
    );
  const left = words(a);
  const right = words(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / Math.max(left.size, right.size);
}

function check(
  axis: HealthAxis,
  id: string,
  ok: boolean,
  weight: number,
  detail: string,
  evidence?: Record<string, unknown>,
  options?: { blocked?: boolean },
): HealthCheck {
  const row: HealthCheck = { id, axis, ok, weight, detail };
  if (evidence !== undefined) row.evidence = evidence;
  if (options?.blocked === true) row.blocked = true;
  return row;
}

/**
 * The canonical row's verdict: does the address the page declares for itself match the address it
 * was pinned under — or the address that actually answered?
 *
 * An HTTP pin can redirect to HTTPS and receive a canonical link naming the final HTTPS URL.
 * Compare the canonical against both the pin and the address that served the document.
 *
 * The rule is "the canonical, when there is one, names this page". The set of addresses that are
 * this page for one request is the pin plus the URL that answered; an intermediate hop is not
 * offered as a match (it is where the request passed through, not where the page lives).
 */
export interface CanonicalVerdict {
  ok: boolean | null;
  /** Which address the canonical named, when it named one of this request's own. */
  matched: 'pinned' | 'answered' | null;
  sentence: string;
  evidence: Record<string, unknown>;
  inapplicable: boolean;
}

export function canonicalVerdict(input: {
  canonical: string | null;
  pinned: string;
  finalUrl?: string | null;
}): CanonicalVerdict {
  const { canonical, pinned } = input;
  const finalUrl = typeof input.finalUrl === 'string' && input.finalUrl.length > 0 ? input.finalUrl : null;
  const answered = finalUrl !== null && finalUrl !== pinned ? finalUrl : null;
  if (canonical === null) {
    return {
      ok: null,
      matched: null,
      sentence: 'no canonical link on the page, so there is nothing to compare with the pinned URL',
      evidence: { canonical: null, pinned },
      inapplicable: true,
    };
  }
  if (sameUrl(canonical, pinned)) {
    // The ordinary case, and it must stay byte-identical: a page that names its own pin.
    return { ok: true, matched: 'pinned', sentence: `${canonical}`, evidence: { canonical, pinned }, inapplicable: false };
  }
  if (answered !== null && sameUrl(canonical, answered)) {
    return {
      ok: true,
      matched: 'answered',
      sentence: `${canonical} — the pinned URL ${pinned} redirects there, and the page names the address that answered it`,
      evidence: { canonical, pinned, finalUrl: answered, matched: 'answered' },
      inapplicable: false,
    };
  }
  return {
    ok: false,
    matched: null,
    sentence: `${canonical} does not match the pinned URL${answered !== null ? ` or the URL that answered (${answered})` : ''}`,
    evidence: answered !== null ? { canonical, pinned, finalUrl: answered } : { canonical, pinned },
    inapplicable: false,
  };
}

/**
 * A row that was not judged. `reason` is mandatory and it alone decides both halves of the row's
 * meaning: the machine-readable reason, and the `inapplicable` boolean a consumer reads (derived from
 * `REASON_FAMILY`, never set by hand, so the two cannot disagree). The honesty layer
 * (`src/core/honesty.ts`) refuses to score a `null` that does not name why, so this is the only way
 * to produce one.
 *
 *   - an `inapplicable` reason means the rule does not apply: the axis may still be healthy;
 *   - an `unmeasured` reason means the rule applies and the check could not answer: the axis is
 *     `unknown`, because a partial read is not a pass.
 */
function unjudged(
  axis: HealthAxis,
  id: string,
  weight: number,
  reason: CheckReason,
  detail: string,
  evidence?: Record<string, unknown>,
  blocked = false,
): HealthCheck {
  const base: HealthCheck = { id, axis, ok: null, weight, detail, reason };
  if (REASON_FAMILY[reason] === 'inapplicable') base.inapplicable = true;
  if (evidence !== undefined) base.evidence = evidence;
  if (blocked) base.blocked = true;
  return base;
}

/* ------------------------------------------------------------------ axes */

/**
 * A redirect chain is part of where the page is, and a failed reachability row has to say so.
 *
 * The pinned URL answering is not the page answering. For example, a pin at
 * `/go` that answers `302 → /missing` (404) read `allowed.reachable: ok=false, "HTTP 404"` — the same
 * sentence as a pin whose own request answered 404, while `observation.fetch` held both the hop list
 * and `finalUrl`. On a surface where reachability is the row that carries the verdict (a non-2xx page,
 * see `allowedChecks`) that sentence is the whole finding, so it named the wrong URL as the dead one.
 *
 * Returns `null` unless the chain moved and ended non-2xx: a 200 (with or without hops) and a direct
 * 404 keep their existing one-clause detail byte-for-byte.
 */
export function redirectChainDetail(url: string, observation: Pick<Observation, 'fetch'>, status: number): string | null {
  const hops = observation.fetch?.redirects ?? [];
  if (hops.length === 0 || (status >= 200 && status < 300)) return null;
  const finalUrl = observation.fetch?.finalUrl ?? hops[hops.length - 1];
  if (!finalUrl || finalUrl === url) return null;
  return `HTTP ${status} after ${hops.length} redirect(s): the pinned URL answered, and ${finalUrl} is what returned HTTP ${status}`;
}

/**
 * The clause every `inapplicable` row uses for a page that did not answer — and the same clause a
 * redirect has to be able to correct.
 *
 * Eleven rows in one report say why they could not be read (`a title could not be read: <clause>`).
 * That clause was written once, as `the page did not answer (HTTP 404)`, and on a chain it repeated
 * the very misstatement `redirectChainDetail` exists to fix: measured on a real fixture with a pin at
 * `/go` answering `302 → /missing` (404), the report read
 *
 *   allowed.reachable      ✗ HTTP 404 after 1 redirect(s): the pinned URL answered, and …/missing is what returned HTTP 404
 *   allowed.required-fields – required fields (name) could not be read: the page did not answer (HTTP 404), …
 *   content.readable       ✗ HTTP 404: the page did not answer, so there is no document to grade
 *   content.title-present  – a title could not be read: the page did not answer (HTTP 404), …
 *
 * — the pin answered (302), eleven rows said it did not, and the two rows that carry a verdict
 * disagreed with each other. The hop/no-hop decision is `redirectChainDetail`'s, so this clause reads
 * it rather than deciding again; only the wording differs, because the clause sits inside a longer
 * sentence and the destination URL is already in the headline row's evidence.
 */
export function unansweredReason(url: string, observation: Pick<Observation, 'fetch'>, status: number): string {
  return redirectChainDetail(url, observation, status) === null
    ? `the page did not answer (HTTP ${status})`
    : `the pinned URL answered; the address it redirected to returned HTTP ${status}`;
}

/**
 * Did the page change, in the terms the drift report uses?
 *
 * `contentHash` is a sha256 over the response body with whitespace collapsed: cheap, and honest about
 * bytes — but a body carries things that are not the page (a per-request nonce, a build stamp, a
 * cache-buster), so a hash difference is not a content change. The drift report's unit is what the
 * page *says* (`diffFacts` over the extracted facts), and `content.page-stable` points the reader at
 * that report — so it must answer from the same evidence, or a row says "changed" beside a report
 * that says nothing moved. Measured before this: a page with a rotating `<script nonce>` read
 * `page content changed since the previous check (informational; see drift)` on every check, with
 * `drift: {cosmetic:0, material:0, policy:0, liveness:0}` and no changes to see.
 */
export function pageStability(
  previous: Pick<Observation, 'facts' | 'httpStatus' | 'fetch' | 'contentHash'> | null,
  observation: Pick<Observation, 'facts' | 'httpStatus' | 'fetch' | 'contentHash'>,
): { changed: boolean; bodyChanged: boolean; fields: string[] } {
  if (!previous) return { changed: false, bodyChanged: false, fields: [] };
  const fields = diffFacts(previous, observation).map((change) => change.field);
  return {
    changed: fields.length > 0,
    bodyChanged: previous.contentHash !== observation.contentHash,
    fields,
  };
}

/** Statuses that mean "the page is there and we were refused", not "the page is broken". */
const ACCESS_REFUSED = new Set([401, 403, 451, 999]);

export function isAccessRefused(status: number): boolean {
  return ACCESS_REFUSED.has(status);
}

/**
 * Statuses that answer with **no representation**: 204 No Content and 205 Reset Content are the two
 * a client must not read a body from (RFC 9110 §15.3.5, §15.3.6). Measured on a 204 that arrived with
 * a body of generic marketplace markup: the kit graded it `content: healthy`, named the listing from
 * that markup and reported every fact of the real page as drift — a page this status says does not
 * exist. Even a body is not evidence: it cannot establish identity or verify a target.
 */
export function isNoContentStatus(status: number): boolean {
  return status === 204 || status === 205;
}

/**
 * Did this observation read a document? Content fields can only be compared between two observations
 * that did. A refused check (403/451), an error page (404/500), and a 204/205 carry no representation,
 * so their facts are either empty or belong to an error shell — comparing them to the real page reports
 * facts of a document that was never served. Measured: `200 → 403 → identical 200` reported the real
 * page's name, title, description and claims as changed, because the restored check compared with the
 * refused observation instead of the last reliable one.
 *
 * Reliability is derived from the **status**, not only from `noContent`: an observation written before
 * that flag existed is still a 204, and a store upgrade must not trust its facts (the upgrade probe
 * measured exactly that).
 */
export function servesContent(
  observation:
    | { httpStatus: number; noContent?: boolean; identity?: { verdict: IdentityVerdict } }
    | null
    | undefined,
): boolean {
  if (!observation) return false;
  if (isNoContentStatus(observation.httpStatus)) return false;
  if (observation.noContent === true) return false;
  // A document that is not *this listing* is not this listing's content either: an unrelated profile
  // or a generic shell read a page, but comparing it with the real one reports every fact of our
  // listing as changed. Identity is the same question as "did we read the page", asked of what the
  // page says.
  if (identityBlocksFacts(observation.identity)) return false;
  return observation.httpStatus >= 200 && observation.httpStatus < 300;
}

/**
 * Why an observation cannot serve as content (or as a content baseline), in one sentence — or
 * `null` when it can. One function so a report and the row that points at it cannot disagree.
 */
export function contentSkipReason(
  observation:
    | { httpStatus: number; noContent?: boolean; identity?: ObservationIdentity }
    | null
    | undefined,
): string | null {
  if (!observation) return null;
  if (isNoContentStatus(observation.httpStatus)) {
    return `this check read no document (HTTP ${observation.httpStatus}), so no content field was compared`;
  }
  const identity = observation.identity;
  if (identityBlocksFacts(identity)) {
    return `this check could not confirm the page is this listing (${identity?.verdict}: ${identity?.reason}), so no content field was compared`;
  }
  if (!(observation.httpStatus >= 200 && observation.httpStatus < 300)) {
    return `this check read no document (HTTP ${observation.httpStatus}), so no content field was compared`;
  }
  return null;
}

/**
 * The content type of an observation whose body this build cannot distil (a PDF, a CSV, an image) —
 * lowercased — or `null` when the document is HTML-like. An absent type is treated as HTML, as it
 * was before format support existed, and `text/xml` / `application/xhtml+xml` are markup.
 *
 * This is declared above **both** axes on purpose: a row that grades an extracted fact (a title, a
 * description, a required field, an image) is a statement about a document, and on a document that
 * was never parsed it is false for a reason that is not true of the page — whichever axis asks it.
 */
export function nonHtmlContentType(observation: Observation): string | null {
  const contentType = (observation.contentType ?? '').toLowerCase();
  if (!contentType || contentType.includes('html') || contentType.includes('xml')) return null;
  return contentType;
}

/** `1024×1024`, or `null` for an asset whose size was not measured. */
function pixelSize(asset: ImageAsset): string | null {
  if (!asset.width || !asset.height) return null;
  return `${asset.width}×${asset.height}`;
}

/** One sentence for the assets a probe could not read, grouped by why. */
function assetRefusal(assets: ImageAsset[]): string {
  const count = (reason: ImageAsset['reason']) => assets.filter((asset) => asset.reason === reason).length;
  const parts: string[] = [];
  const robots = count('robots');
  if (robots) parts.push(`${robots} refused by robots.txt (never requested)`);
  const access = count('access-refused');
  if (access) parts.push(`${access} behind an access wall (401/403/451/sign-in)`);
  const format = count('unsupported-format');
  if (format) parts.push(`${format} in a format this build cannot measure`);
  const failed = assets.length - robots - access - format;
  if (failed > 0) parts.push(`${failed} could not be read`);
  return parts.join(', ');
}

/**
 * The asset spec: a declared logo minimum is a claim about *pixels*, so it is answered by the bytes
 * that answered, not by the number of `<img>` tags on the page.
 */
function assetSpecCheck(
  images: string[],
  assets: ImageAsset[] | null,
  logoMinPx: number | null,
  unchecked: string[] = [],
): HealthCheck {
  const minimum = logoMinPx === null ? null : `${logoMinPx}px logo minimum`;
  if (images.length === 0) {
    // A surface that declares no logo minimum cannot fail one. `logoMinPx: null` means the profile
    // asks for no asset at all (a review site's reviewer writes the profile; an unknown shape has no
    // rule), exactly as an empty `descriptionLengths` means there is no copy rule to violate — and
    // that case has read `ok: null` since the profiles were split. Measured on a real fixture before
    // the fix: a `review_site` page whose only content was a title and a description read
    // `allowed.asset-spec: false — no image asset found (logo/OG image missing)` and lost the axis a
    // point for a rule its surface never declared. Silence is not a rule.
    if (logoMinPx === null) {
      return unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        'no-asset-rule',
        'no image on the page, and this surface declares no logo minimum, so the asset spec is not applicable',
        { images: [], logoMinPx, measured: false },
      );
    }
    return check(
      'allowed',
      'allowed.asset-spec',
      false,
      1,
      `no image asset found (logo/OG image missing); this surface asks for a ${minimum}`,
      { images: [], logoMinPx },
    );
  }
  if (!assets) {
    // A tag is not a file. Saying `ok: true` here passed a 404 and a 1×1 pixel on a surface that
    // asks for 1024px, so an unmeasured asset is `ok: null` — named, never a pass. Reading images is
    // opt-in (no probe, no request), so the row is `inapplicable`: the axis is graded on what it saw.
    return unjudged(
      'allowed',
      'allowed.asset-spec',
      1,
      'no-image-probe',
      `${images.length} image asset(s) found — ${logoMinPx === null ? '' : `this surface asks for a ${minimum}, and `}the images were never read, so the asset spec is unverified (set an ImageProbe)`,
      { images: images.slice(0, 3), logoMinPx, measured: false },
    );
  }
  const measured = assets.filter((asset) => pixelSize(asset) !== null);
  const broken = assets.filter((asset) => asset.ok === false);
  const unread = assets.filter((asset) => asset.ok === null);
  if (measured.length > 0) {
    // The largest image is the candidate: a page carries icons and logos, and the spec is about the
    // one the program would take.
    const best = measured.reduce((left, right) =>
      Math.min(left.width ?? 0, left.height ?? 0) >= Math.min(right.width ?? 0, right.height ?? 0) ? left : right,
    );
    const size = pixelSize(best) as string;
    const smallestSide = Math.min(best.width ?? 0, best.height ?? 0);
    // A partial sample is never decisive, in either direction: an unread image could be the one the
    // program would take, so it can neither confirm nor fail the spec. This covers the profile with
    // no declared minimum too — "an image was read" is still a claim about the sample.
    const partial =
      unchecked.length > 0
        ? `${unchecked.length} image(s) were not read (image budget): the spec is unverified`
        : null;
    if (logoMinPx === null) {
      // No declared floor means there is no spec to grade, so measuring an image cannot pass one.
      // The reading is still named (a reader wants to know what was found), but the row is
      // inapplicable — the same classification the no-image branch uses, and the copy-length row
      // uses when a surface declares no copy rule. Passing here was a claim about a rule that does
      // not exist; an unmarked null was a claim that something could not be answered. Neither is so.
      return unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        'no-asset-rule',
        `${size} image asset read (${best.format}); this surface declares no logo minimum, so the asset spec is not graded${partial ? ` (and ${partial})` : ''}`,
        { assets: assetEvidence(assets), logoMinPx, measured: true, unchecked: partial ? unchecked.slice(0, 3) : undefined },
      );
    }
    const meets = smallestSide >= logoMinPx;
    if (partial) {
      return unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        'image-sample',
        `${size} image asset ${meets ? 'meets' : 'is below'} this surface's ${minimum}, but ${partial}`,
        { assets: assetEvidence(assets), logoMinPx, measured: true, smallestSide, unchecked: unchecked.slice(0, 3) },
      );
    }
    return check(
      'allowed',
      'allowed.asset-spec',
      meets,
      1,
      meets
        ? `${size} image asset meets this surface's ${minimum}`
        : `${size} image asset is below this surface's ${minimum}`,
      { assets: assetEvidence(assets), logoMinPx, measured: true, smallestSide },
    );
  }
  if (broken.length === assets.length) {
    // Every image that was *read* failed — but an unread one could be the logo, so a partial sample
    // cannot fail the spec either. Unknown, with both facts named.
    const failed = `${broken.length} image asset(s) found but none answered (${broken.map((asset) => `HTTP ${asset.status}`).join(', ')})`;
    // Same rule as the no-image branch above: with no declared minimum there is no spec to fail, so
    // a broken image is evidence (named) and not a rule violation. It cannot block the axis either
    // — nothing was asked for — so the row is inapplicable rather than an unmarked null.
    if (logoMinPx === null) {
      return unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        'no-asset-rule',
        `${failed}${unchecked.length > 0 ? `, and ${unchecked.length} image(s) were not read (image budget)` : ''}; this surface declares no logo minimum, so the asset spec is not graded`,
        { assets: assetEvidence(assets), logoMinPx, measured: false, unchecked: unchecked.length > 0 ? unchecked.slice(0, 3) : undefined },
      );
    }
    if (unchecked.length > 0) {
      return unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        'image-sample',
        `${failed}, and ${unchecked.length} image(s) were not read (image budget): the spec is unverified`,
        { assets: assetEvidence(assets), logoMinPx, measured: false, unchecked: unchecked.slice(0, 3) },
      );
    }
    return check(
      'allowed',
      'allowed.asset-spec',
      false,
      1,
      failed,
      { assets: assetEvidence(assets), logoMinPx, measured: false, unchecked: unchecked.slice(0, 3) },
    );
  }
  // Nothing was readable: not a pass (no pixel was seen) and not a failure (nothing said the asset
  // is missing) — the same rule link resolution keeps.
  return unjudged(
    'allowed',
    'allowed.asset-spec',
    1,
    'images-unreadable',
    `no image asset could be read: ${assetRefusal([...unread, ...broken])}`,
    { assets: assetEvidence(assets), logoMinPx, measured: false },
  );
}

function assetEvidence(assets: ImageAsset[]): Array<Record<string, unknown>> {
  return assets.slice(0, 3).map((asset) => ({
    url: asset.url,
    status: asset.status,
    width: asset.width,
    height: asset.height,
    format: asset.format,
    ...(asset.reason === undefined ? {} : { reason: asset.reason }),
  }));
}

export function allowedChecks(context: HealthContext): HealthCheck[] {
  const canonical = context.canonical ?? null;
  const base = rulesFor(context.listing.type, context.rules);
  const rules = canonical
    ? {
        ...base,
        requiredFields: canonical.requiredFields,
        // the block we wrote is the floor: the page must carry at least the copy we approved,
        // while the nominal target stays metadata for whoever writes the submission
        descriptionLengths: canonical.description ? [canonical.description.text.length] : base.descriptionLengths,
        bannedClaimPatterns: [...base.bannedClaimPatterns, ...canonical.prohibitedClaims],
      }
    : base;
  const facts = context.observation.facts;
  const checks: HealthCheck[] = [];
  const status = context.observation.httpStatus;
  /** The content type, when this build cannot distil the body into listing facts (a PDF, a CSV). */
  const unsupportedByType = nonHtmlContentType(context.observation);

  if (isAccessRefused(status)) {
    return [
      {
        id: 'allowed.access',
        axis: 'allowed',
        ok: false,
        weight: 3,
        detail: `HTTP ${status}: access refused (bot challenge or sign-in wall) — the surface exists but was not readable from here`,
        blocked: true,
        evidence: { status },
      },
    ];
  }

  const hopDetail = redirectChainDetail(context.observation.url, context.observation, status);
  checks.push(
    check(
      'allowed',
      'allowed.reachable',
      status >= 200 && status < 300,
      3,
      // The no-content sentence wins over the hop detail: a 204 that arrived after a redirect is
      // still an answer with no document, and the hop is evidence, not the verdict.
      isNoContentStatus(status) ? `HTTP ${status} — the endpoint answered, but with no content` : (hopDetail ?? `HTTP ${status}`),
      {
        status,
        ...(isNoContentStatus(status) ? { noContent: true } : {}),
        ...(!isNoContentStatus(status) && hopDetail !== null
          ? { finalUrl: context.observation.fetch.finalUrl, redirects: context.observation.fetch.redirects.slice(0, 5) }
          : {}),
      },
    ),
  );

  // The listing's own record does not come from the page, so it is graded on every path, including
  // one where the page never arrived.
  const recordRows = (): HealthCheck[] => [
    context.listing.claimState === 'unclaimable'
      ? unjudged(
          'allowed',
          'allowed.claim-state',
          1,
          'unclaimable-surface',
          'unclaimable surface: edits are influence, not ownership',
          { claimState: context.listing.claimState },
        )
      : check(
          'allowed',
          'allowed.claim-state',
          true,
          1,
          `claim state ${context.listing.claimState}`,
          { claimState: context.listing.claimState },
        ),
    check(
      'allowed',
      'allowed.status-settled',
      context.listing.status !== 'rejected' && context.listing.status !== 'declined' && context.listing.status !== 'lapsed',
      1,
      `listing status ${context.listing.status}`,
      { status: context.listing.status },
    ),
  ];

  // A 204 answers, but with nothing: `allowed.reachable` is true (the endpoint was there) and the
  // listing's own record can still be graded, yet no rule a surface declares can be read off a
  // response that carries no representation — even when a body arrived, the status says it is not the
  // page. So the four fact-shaped rows are `inapplicable`, and one `blocked` row keeps the axis from
  // reading healthy over evidence it does not have (the same shape a non-HTML document gets).
  if (isNoContentStatus(status)) {
    const why = `the response carried no content (HTTP ${status})`;
    return [
      ...checks,
      unjudged(
        'allowed',
        'allowed.required-fields',
        3,
        'no-document',
        `required fields (${rules.requiredFields.join(', ')}) could not be read: ${why}, so there is no submission page to grade`,
        { required: rules.requiredFields, status },
      ),
      unjudged(
        'allowed',
        'allowed.claims-permitted',
        2,
        'no-document',
        `prohibited claims could not be checked: ${why}`,
        { declared: rules.bannedClaimPatterns.length, status },
      ),
      unjudged(
        'allowed',
        'allowed.copy-length',
        1,
        'no-document',
        `description length could not be read: ${why}`,
        { declared: [...rules.descriptionLengths], type: context.listing.type, status },
      ),
      unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        'no-document',
        `image assets could not be read: ${why}`,
        { logoMinPx: rules.logoMinPx, measured: false, status },
      ),
      ...recordRows(),
      unjudged(
        'allowed',
        'allowed.rules-unmeasured',
        1,
        'rules-unmeasured',
        `the program's submission rules were not graded: ${why}; a 204 establishes no identity and verifies no target`,
        { status, noContent: true },
        true,
      ),
    ];
  }

  // A document that is not this listing's page cannot be graded by what the surface requires of this
  // listing: "required fields present" or "description within the 80–160 range" would be statements
  // about somebody else's page. Reachability and the listing's own record still stand, the four
  // fact-shaped rows are `inapplicable`, and one blocked row keeps the axis from reading healthy over
  // a page whose identity nobody confirmed.
  const identity = context.identity ?? context.observation.identity ?? null;
  if (identity && identityBlocksFacts(identity)) {
    const why = identity.reason;
    const factReason: CheckReason = identity.verdict === 'unknown' ? 'policy-unanswered' : 'identity-unconfirmed';
    return [
      ...checks,
      unjudged(
        'allowed',
        'allowed.required-fields',
        3,
        factReason,
        `required fields (${rules.requiredFields.join(', ')}) were not graded: ${why}`,
        { required: rules.requiredFields, status, verdict: identity.verdict },
      ),
      unjudged(
        'allowed',
        'allowed.claims-permitted',
        2,
        factReason,
        `prohibited claims could not be checked: ${why}`,
        { declared: rules.bannedClaimPatterns.length, status, verdict: identity.verdict },
      ),
      unjudged(
        'allowed',
        'allowed.copy-length',
        1,
        factReason,
        `description length was not graded: ${why}`,
        { declared: [...rules.descriptionLengths], type: context.listing.type, status, verdict: identity.verdict },
      ),
      unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        factReason,
        `image assets were not graded: ${why}`,
        { logoMinPx: rules.logoMinPx, measured: false, status, verdict: identity.verdict },
      ),
      ...recordRows(),
      unjudged(
        'allowed',
        'allowed.rules-unmeasured',
        1,
        'rules-unmeasured',
        `the program's submission rules were not graded: ${why}; this URL does not currently serve this listing`,
        { status, verdict: identity.verdict, policy: identity.policy },
        true,
      ),
    ];
  }

  // A page that did not answer is not the surface. On a 404 (or a 500) the body is an error page,
  // and grading its facts grades that page as if it were the listing: measured, a 404 whose whole
  // body was `<title>Not Found</title>` read `required fields present: name` — a pass over a name
  // the page never supplied — while the row that carries the finding, `allowed.reachable`, failed,
  // and the axis read 63 for a page that does not exist. Nothing a surface declares can be read off
  // a page that never arrived, so the four fact-shaped rows are `inapplicable` here and
  // reachability decides the axis (2 of 5 weight, 40 — `unhealthy`).
  if (!(status >= 200 && status < 300) && !unsupportedByType) {
    const why = unansweredReason(context.observation.url, context.observation, status);
    return [
      ...checks,
      unjudged(
        'allowed',
        'allowed.required-fields',
        3,
        'error-page',
        `required fields (${rules.requiredFields.join(', ')}) could not be read: ${why}, and an error page is not the listing`,
        { required: rules.requiredFields, status },
      ),
      unjudged(
        'allowed',
        'allowed.claims-permitted',
        2,
        'error-page',
        `prohibited claims could not be checked: ${why}`,
        { declared: rules.bannedClaimPatterns.length, status },
      ),
      unjudged(
        'allowed',
        'allowed.copy-length',
        1,
        'error-page',
        `description length could not be read: ${why}`,
        { declared: [...rules.descriptionLengths], type: context.listing.type, status },
      ),
      unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        'error-page',
        `image assets could not be read: ${why}`,
        { logoMinPx: rules.logoMinPx, measured: false, status },
      ),
      ...recordRows(),
    ];
  }

  // A PDF or other non-HTML document is reachable and its record can still be graded, but its
  // *submission rules* cannot: required fields, prohibited claims, copy length and the logo are all
  // questions about an extracted document. Measured before this: a real `application/pdf` responder
  // read `allowed: unhealthy (50)` over "missing required fields: name, description", "description 0
  // chars, this surface accepts 80–160" and "no image asset found" — three failures for a document
  // this build never parsed. Each fact-shaped row is now `ok: null` naming the format, and one
  // `blocked` row keeps the axis from reading healthy on evidence it does not have.
  const unsupported = unsupportedByType;

  const missing = unsupported ? [] : rules.requiredFields.filter((field) => !present(factField(facts, field)));
  if (unsupported) {
    checks.push(
      unjudged(
        'allowed',
        'allowed.required-fields',
        3,
        'unsupported-format',
        `required fields (${rules.requiredFields.join(', ')}) could not be read: non-HTML content type (${unsupported}); this build extracts HTML only`,
        { required: rules.requiredFields, contentType: unsupported },
      ),
    );
  } else {
    checks.push(
      check(
        'allowed',
        'allowed.required-fields',
        missing.length === 0,
        3,
        missing.length === 0 ? `required fields present: ${rules.requiredFields.join(', ')}` : `missing required fields: ${missing.join(', ')}`,
        { required: rules.requiredFields, missing },
      ),
    );
  }

  if (unsupported) {
    checks.push(
      unjudged(
        'allowed',
        'allowed.claims-permitted',
        2,
        'unsupported-format',
        `prohibited claims could not be checked: non-HTML content type (${unsupported}); this build extracts HTML only`,
        { contentType: unsupported, declared: rules.bannedClaimPatterns.length },
      ),
    );
  } else if (rules.bannedClaimPatterns.length > 0) {
    const haystack = [facts.description ?? '', ...facts.claims].join('\n');
    const hits = rules.bannedClaimPatterns.filter((pattern) => {
      try {
        return new RegExp(pattern, 'i').test(haystack);
      } catch {
        return haystack.toLowerCase().includes(pattern.toLowerCase());
      }
    });
    checks.push(
      check(
        'allowed',
        'allowed.claims-permitted',
        hits.length === 0,
        2,
        hits.length === 0 ? 'no prohibited claims found' : `prohibited claims: ${hits.join(', ')}`,
        { hits },
      ),
    );
  } else {
    checks.push(
      unjudged(
        'allowed',
        'allowed.claims-permitted',
        2,
        'no-program-rules',
        'no program rules declared; prohibited-claim list unknown',
      ),
    );
  }

  if (canonical && canonical.claims.length > 0) {
    const authorised = canonical.claims.map((claim) => claim.text.toLowerCase());
    const unapproved = facts.claims.filter((claim) => {
      const text = claim.toLowerCase();
      return !authorised.some((ok) => text.includes(ok) || ok.includes(text.slice(0, 40)));
    });
    checks.push(
      check(
        'allowed',
        'allowed.claims-canonical',
        unapproved.length === 0,
        2,
        unapproved.length === 0
          ? `every claim on the page is in the canonical profile (${canonical.claims.length} approved)`
          : `${unapproved.length} claim(s) on the page are not in the canonical profile`,
        { unapproved: unapproved.slice(0, 3), place: canonical.placeName },
      ),
    );
  }

  const lengths = [...rules.descriptionLengths].sort((a, b) => a - b);
  const bounds = descriptionBounds(rules.descriptionLengths);
  if (unsupported) {
    checks.push(
      unjudged(
        'allowed',
        'allowed.copy-length',
        1,
        'unsupported-format',
        `description length could not be read: non-HTML content type (${unsupported}); this build extracts HTML only`,
        { contentType: unsupported, declared: lengths, type: context.listing.type },
      ),
    );
  } else if (bounds) {
    const length = facts.description?.length ?? 0;
    const within = length >= bounds.min && (bounds.max === null || length <= bounds.max);
    const ceiling = bounds.max;
    const expected =
      ceiling === null
        ? `at least ${bounds.min}`
        : `${bounds.min}–${ceiling}`;
    const detail = within
      ? ceiling === null
        ? `description ${length} chars meets the ${bounds.min}-char minimum for this surface`
        : `description ${length} chars is within this surface's ${expected} range`
      : length < bounds.min
        ? `description ${length} chars, this surface accepts ${expected}`
        : `description ${length} chars, over this surface's ${ceiling}-char ceiling`;
    checks.push(
      check('allowed', 'allowed.copy-length', within, 1, detail, {
        length,
        target: bounds.min,
        ceiling,
        type: context.listing.type,
      }),
    );
  } else if (lengths.length > 0) {
    // A rule this build cannot read as a floor/ceiling pair is not a pass and not a failure: say
    // what the surface declared instead of grading against a rule invented from its first number.
    checks.push(
      unjudged(
        'allowed',
        'allowed.copy-length',
        1,
        'copy-rule-unreadable',
        `this surface declares ${lengths.length} description lengths (${lengths.join(', ')}) — not a minimum/ceiling pair this build can grade`,
        { declared: lengths, type: context.listing.type },
      ),
    );
  } else {
    // When the surface declares no copy rule, mark the check inapplicable. An unmarked null would
    // indicate missing evidence and prevent the axis from being scored.
    checks.push(
      unjudged(
        'allowed',
        'allowed.copy-length',
        1,
        'no-copy-rule',
        `no copy-length rule for a ${context.listing.type} surface: this profile declares no submission description`,
        { type: context.listing.type, shape: rules.shape },
      ),
    );
  }

  // The only check that talks about a *logo*, and the one every profile with a logo declares a
  // minimum for (`logoMinPx`: 512 on a directory card, 1024 for an app-store icon). Counting `<img>`
  // tags cannot hold that promise — measured: a 1×1 tracking pixel and a logo that answered 404 both
  // read `ok: true, "1 image asset(s) found"` and left the axis healthy on a surface that asks for
  // 1024px. So the row passes only when an image was *read* and measured; when no probe ran it says
  // `ok: null` with the reason instead of passing on a tag it never fetched.
  if (unsupported) {
    checks.push(
      unjudged(
        'allowed',
        'allowed.asset-spec',
        1,
        'unsupported-format',
        `image assets could not be read: non-HTML content type (${unsupported}); this build extracts HTML only`,
        { contentType: unsupported, logoMinPx: rules.logoMinPx, measured: false },
      ),
    );
  } else {
    checks.push(assetSpecCheck(facts.images, context.assets ?? null, rules.logoMinPx, context.assetsUnchecked ?? []));
  }

  checks.push(...recordRows());

  // The rows above measured reachability and the listing's own record; four rows about the
  // document were not measurable at all. `blocked` is the state for exactly that — the surface
  // exists, but this build did not see enough of it to grade its rules — so the axis carries no
  // score instead of reporting the reachable rows as a pass.
  if (unsupported) {
    checks.push(
      unjudged(
        'allowed',
        'allowed.rules-unmeasured',
        1,
        'rules-unmeasured',
        `the program's submission rules were not graded: non-HTML content type (${unsupported}); this build extracts HTML only`,
        { contentType: unsupported },
        true,
      ),
    );
  }

  return checks;
}

export function contentChecks(context: HealthContext): HealthCheck[] {
  const facts = context.observation.facts;
  const checks: HealthCheck[] = [];

  if (isAccessRefused(context.observation.httpStatus)) {
    return [
      unjudged(
        'content',
        'content.readable',
        1,
        'access-refused',
        'not evaluated: access refused, so the page content was never available',
        { status: context.observation.httpStatus },
        true,
      ),
    ];
  }

  // A 204 (or 205) carries no representation: there is no document to grade, and a body that arrived
  // anyway is not one — the status says so. For example, a 204 answered with generic
  // marketplace markup read `content: healthy (100)` (a pass over a page that does not exist) and, on
  // the next check, the entire real listing read as removed. One row carries the reason and the axis
  // carries no score, the same shape an access refusal gets.
  if (isNoContentStatus(context.observation.httpStatus)) {
    const status = context.observation.httpStatus;
    return [
      unjudged(
        'content',
        'content.readable',
        1,
        'no-document',
        `HTTP ${status}: the response carried no content (No Content), so there is no document to grade`,
        { status, noContent: true, bytes: context.observation.bytes },
        true,
      ),
    ];
  }

  // A PDF or other non-HTML document is not "missing a description" — it is a format this build
  // cannot distil. Say so, once, and stop: every row below asks a question about an extracted HTML
  // document (a title, a description, a canonical link), so on a PDF all of them are false for a
  // reason that is not true of the page. Measured before this returned: a `application/pdf` responder
  // read `content: unhealthy (14)` over four rows — "no title", "description 0 chars, below the
  // 40-char readability floor" — for a document this build never parsed.
  const contentType = nonHtmlContentType(context.observation);
  if (contentType) {
    return [
      check(
        'content',
        'content.format-supported',
        false,
        2,
        `non-HTML content type (${contentType}); this build extracts HTML only`,
        { contentType },
      ),
    ];
  }

  // A page that did not answer is not a document. On a 404 the body is an error page, and grading
  // its facts grades that page as if it were the listing — a 404 whose
  // whole body was `<title>Not Found</title>` read `content: degraded (60)` over
  // `content.title-present: true — "Not Found"` (a pass over a robot title, weight 2),
  // `content.description-length: false` (a failure about copy a dead page never had), two unmarked
  // nulls, and `page unchanged` — every row a statement about an error page. `content.readable` now
  // carries the verdict the way `allowed.reachable` does, and every document row is `ok: null` +
  // `inapplicable`: nothing extracted from an error page answers a question about the surface.
  const status = context.observation.httpStatus;
  if (!(status >= 200 && status < 300)) {
    // One finding, two headline rows: `allowed.reachable` and `content.readable` both carry the
    // verdict on a non-2xx page, so they print `redirectChainDetail`'s sentence verbatim — the same
    // words for the same fact, on both axes, diffable by eye. Before this, the content axis said
    // "the page did not answer" about a pin that had answered (302) one axis up.
    const hopDetail = redirectChainDetail(context.observation.url, context.observation, status);
    const why = unansweredReason(context.observation.url, context.observation, status);
    const hopEvidence =
      hopDetail === null
        ? { status }
        : {
            status,
            finalUrl: context.observation.fetch.finalUrl,
            redirects: context.observation.fetch.redirects.slice(0, 5),
          };
    return [
      check(
        'content',
        'content.readable',
        false,
        3,
        hopDetail ?? `HTTP ${status}: the page did not answer, so there is no document to grade`,
        hopEvidence,
      ),
      unjudged(
        'content',
        'content.title-present',
        2,
        'error-page',
        `a title could not be read: ${why}, and an error page is not the listing`,
        { status },
      ),
      unjudged(
        'content',
        'content.description-length',
        2,
        'error-page',
        `description length could not be read: ${why}`,
        { floor: READABILITY_FLOOR, status },
      ),
      unjudged(
        'content',
        'content.canonical-matches',
        2,
        'error-page',
        `the canonical link could not be read: ${why}`,
        { pinned: context.listing.url, status },
      ),
      unjudged(
        'content',
        'content.no-dead-links',
        2,
        'error-page',
        `outbound links could not be checked: ${why}, and an error page's links are not the listing's`,
        { status },
      ),
      unjudged(
        'content',
        'content.no-stale-years',
        1,
        'error-page',
        `claims could not be read: ${why}`,
        { status },
      ),
      unjudged(
        'content',
        'content.approved-copy',
        3,
        'error-page',
        `approved copy could not be compared: ${why}`,
        { status },
      ),
    ];
  }

  // A document that is not *this listing* is not this listing's content. The host's policy reads the
  // page against the name it approved; when the page names somebody else (`unrelated`) or names no
  // listing at all (`unknown`, a generic shell), every row below would be a statement about a page
  // that is not ours — for example, a URL that started serving another company read
  // `content: healthy (100)` and reported the real listing's name, title, description and claims as
  // material changes. One row carries the verdict; the document rows are `ok: null` +
  // `inapplicable`, and the axis cannot read healthy over a page nobody confirmed.
  const identity = context.identity ?? context.observation.identity ?? null;
  if (identity && identityBlocksFacts(identity)) {
    const blocked = identity.verdict === 'unknown';
    const why = identity.reason;
    // A page that names somebody else is evidence that this URL is not this listing; a policy that
    // could not answer is a check that applied and could not be read. Two reasons, because the axis
    // states differ: `unrelated` is `blocked`, `unknown` reports the gap.
    const reason: CheckReason = blocked ? 'policy-unanswered' : 'identity-unconfirmed';
    return [
      blocked
        ? unjudged(
            'content',
            'content.identity',
            3,
            reason,
            why,
            { verdict: identity.verdict, policy: identity.policy, seen: identity.seen, matched: identity.matched },
            true,
          )
        : check(
            'content',
            'content.identity',
            false,
            3,
            why,
            { verdict: identity.verdict, policy: identity.policy, seen: identity.seen, matched: identity.matched },
          ),
      unjudged('content', 'content.title-present', 2, reason, `a title could not be graded: ${why}`, {}),
      unjudged(
        'content',
        'content.description-length',
        2,
        reason,
        `description length could not be graded: ${why}`,
        { floor: READABILITY_FLOOR },
      ),
      unjudged('content', 'content.canonical-matches', 2, reason, `the canonical link could not be graded: ${why}`, {}),
      unjudged('content', 'content.no-dead-links', 2, reason, `outbound links could not be graded: ${why}`, {}),
      unjudged('content', 'content.no-stale-years', 1, reason, `claims could not be graded: ${why}`, {}),
      unjudged('content', 'content.approved-copy', 3, reason, `approved copy could not be compared: ${why}`, {}),
    ];
  }

  // A confirmed document gets an informational row (weight 0, so identity can never lift a score):
  // it is the answer to "is this page even ours", and staff review wants it beside the grade.
  if (identity) {
    checks.push(
      check(
        'content',
        'content.identity',
        true,
        0,
        identity.reason,
        { verdict: identity.verdict, policy: identity.policy, seen: identity.seen, matched: identity.matched },
      ),
    );
  }

  checks.push(
    check(
      'content',
      'content.title-present',
      present(facts.title) || present(facts.name),
      2,
      facts.title ?? facts.name ?? 'no title',
    ),
  );

  const description = facts.description ?? '';
  // This is a readability floor, not a program rule: whatever the surface asks for, a listing page
  // with almost no descriptive text cannot be compared or checked. The program's own minimum lives
  // on the allowed axis (`allowed.copy-length`), so one short blurb is not counted twice.
  checks.push(
    check(
      'content',
      'content.description-length',
      description.length >= READABILITY_FLOOR,
      2,
      description.length >= READABILITY_FLOOR
        ? `description ${description.length} chars`
        : `description ${description.length} chars, below the ${READABILITY_FLOOR}-char readability floor`,
      { length: description.length, floor: READABILITY_FLOOR },
    ),
  );

  // A listing pinned at a deep URL that now resolves to a shallower page is the §1.1 claim state in
  // action: the program exists, the deep link has rotted. It is actionable, not a fetch failure.
  const pinnedPath = safePath(context.listing.url);
  const finalPath = safePath(context.observation.fetch.finalUrl ?? context.listing.url);
  if (pinnedPath !== null && finalPath !== null && pinnedPath !== finalPath && depth(finalPath) < depth(pinnedPath)) {
    checks.push(
      check(
        'content',
        'content.deeplink-intact',
        false,
        2,
        `deeplink rotted: ${pinnedPath} now resolves to ${finalPath} (the program page still exists)`,
        { pinnedUrl: context.listing.url, finalUrl: context.observation.fetch.finalUrl, pinnedPath, finalPath },
      ),
    );
  }

  // A page that declares no canonical has nothing to compare: the rule is "the canonical, when there
  // is one, names this page". `ok: null` alone is not enough — the scorer reads an unmarked null as
  // evidence it never got, so every page without a `<link rel=canonical>` read `content: unknown`
  // while every other row had been measured (measured on the built CLI, a fully checked page with a
  // title, a description and its one outbound link). Absence of input is not absence of evidence.
  //
  // "This page" is the pin *or* the URL that answered: a listing pinned at `http://…` whose request
  // redirects to `https://…` and whose canonical names `https://…` was read as pointing elsewhere
  // (measured on the real web, see `canonicalVerdict`).
  const canonical = canonicalVerdict({
    canonical: facts.canonical,
    pinned: context.listing.url,
    finalUrl: context.observation.fetch?.finalUrl ?? null,
  });
  checks.push(
    canonical.ok === null
      ? unjudged(
          'content',
          'content.canonical-matches',
          2,
          'no-canonical',
          canonical.sentence,
          canonical.evidence,
        )
      : check(
          'content',
          'content.canonical-matches',
          canonical.ok,
          2,
          canonical.sentence,
          canonical.evidence,
        ),
  );

  // Outbound link resolution only runs when a LinkChecker was configured; every link is a real
  // request, so this is never silently "passed" when nothing was checked.
  const uncheckable = context.linksUncheckable ?? [];
  // A link the HTTP checker cannot resolve was never checked, so it is named beside the result —
  // it can neither break the check nor pass it.
  const skipped = uncheckable.length ? `, ${uncheckable.length} link(s) not checkable over HTTP` : '';
  // A link the budget left unread was never requested either. It belongs beside the result for the
  // same reason: a sample of a page is not the page. Measured before this: four outbound links with
  // a 404 among them and `--check-links 2` read `content: healthy (100)`, `2 outbound link(s)
  // resolved` — the dead link was never requested and nothing said two links went unread.
  const unchecked = context.linksUnchecked ?? [];
  const budgetNote = unchecked.length ? `, ${unchecked.length} not checked (link budget)` : '';
  if (context.links && context.links.length > 0) {
    const total = context.links.length + unchecked.length;
    // A link is broken only when the target answered badly. A robots refusal (never requested) or
    // an access-refused status (sign-in / bot wall) is "exists, not readable from here": counted
    // separately, so one dead link does not become three.
    const broken = context.links.filter((link: LinkResolution) => link.ok === false);
    const refused = context.links.filter((link: LinkResolution) => link.ok === null);
    const unreachable = broken.filter((link: LinkResolution) => link.status === null);
    const refusedNote = refused.length ? `, ${refusalSummary(refused)}` : '';
    if (broken.length === 0 && refused.length > 0) {
      checks.push(
        unjudged(
          'content',
          'content.no-dead-links',
          2,
          'links-unreadable',
          `no outbound link resolved: ${refusalSummary(refused)} — nothing was read, so nothing is broken${skipped}${budgetNote}`,
          { checked: context.links.length, broken: [], refused: refusedJson(refused), uncheckable, unchecked },
        ),
      );
    } else if (broken.length === 0 && unchecked.length > 0) {
      // "No dead links" is a claim about every outbound link. A sample that read well cannot answer
      // it, so the row says how much of the page was read and stays an unknown rather than a pass.
      checks.push(
        unjudged(
          'content',
          'content.no-dead-links',
          2,
          'link-sample',
          `${context.links.length} of ${total} outbound link(s) checked, ${unchecked.length} not checked (link budget): no dead link among those read${refusedNote}${skipped}`,
          { checked: context.links.length, unchecked, broken: [], refused: refusedJson(refused), uncheckable },
        ),
      );
    } else {
      checks.push(
        check(
          'content',
          'content.no-dead-links',
          broken.length === 0,
          2,
          broken.length === 0
            ? `${context.links.length - refused.length} outbound link(s) resolved${refusedNote}${skipped}`
            : `${broken.length} of ${total} link(s) broken${unreachable.length ? ` (${unreachable.length} unreachable)` : ''}${refusedNote}${skipped}${budgetNote}`,
          {
            checked: context.links.length,
            broken: broken.map((link: LinkResolution) => ({ url: link.url, status: link.status })),
            refused: refusedJson(refused),
            uncheckable,
            unchecked,
          },
        ),
      );
    }
  } else if (context.links && uncheckable.length > 0) {
    // The checker ran and found nothing it can resolve: every outbound link uses a scheme other
    // than http(s). Not a pass (nothing was fetched), not a failure (nothing was broken).
    checks.push(
      unjudged(
        'content',
        'content.no-dead-links',
        1,
        'links-uncheckable',
        `no outbound link is checkable over HTTP: ${uncheckable.length} link(s) use a scheme other than http(s)`,
        { checked: 0, broken: [], uncheckable },
      ),
    );
  } else if (context.links) {
    // Resolution ran and found nothing outbound: the page links only to itself. That is not a
    // pass (nothing was fetched) and not "not enabled" (a checker answered). When the checker
    // answered nothing *and* there was nothing outbound, there was no input for the check at all —
    // inapplicable, so a fully measured page with no outbound link can still grade its axis (an
    // unmarked null here read `content: unknown` over five rows that had all been measured).
    const unchecked = context.linksUnchecked ?? [];
    if (unchecked.length > 0) {
      // The checker answered nothing, so "nothing outbound" is not the explanation — say what
      // was left unread instead of claiming the page links only to itself.
      checks.push(
        unjudged(
          'content',
          'content.no-dead-links',
          1,
          'links-unreadable',
          `link resolution read 0 of ${unchecked.length} outbound link(s) (checker answered nothing): dead links unverified`,
          { checked: 0, broken: [], unchecked: unchecked.slice(0, 3) },
        ),
      );
    } else {
      checks.push(
        unjudged(
          'content',
          'content.no-dead-links',
          1,
          'no-outbound-links',
          'no outbound links to resolve: every link on the page is the page itself',
          { checked: 0, broken: [] },
        ),
      );
    }
  } else {
    checks.push(
      unjudged(
        'content',
        'content.no-dead-links',
        1,
        'links-not-enabled',
        'link resolution is not enabled (set a LinkChecker and a per-check link budget)',
      ),
    );
  }

  const year = (context.now?.() ?? new Date()).getUTCFullYear();
  // A founding year is a fact, not a stale claim; only recency claims age out.
  const stale = dedupeStrings([facts.description ?? '', ...facts.claims, ...facts.headings])
    .flatMap((text) => text.split(/(?<=[.!?])\s+(?=[A-Z0-9"“])/))
    .filter((sentence) => !/(founded|established|est\.|incorporated|since|©|copyright)/i.test(sentence))
    .flatMap((sentence) => sentence.match(/\b(19|20)\d{2}\b/g) ?? [])
    .map(Number)
    .filter((value) => Number.isFinite(value) && value < year - 2);
  checks.push(
    check(
      'content',
      'content.no-stale-years',
      stale.length === 0,
      1,
      stale.length === 0 ? 'no stale year references' : `stale year references: ${dedupeStrings(stale.map(String)).join(', ')}`,
      { stale },
    ),
  );

  const approved = context.approved ?? context.canonical?.listingFact ?? null;
  if (approved) {
    // with a canonical profile the target is the exact block the place renders; the legacy
    // oneLiner/80/160 fallback only applies to a bare fact master
    const target =
      context.canonical?.description?.text ??
      approved.oneLiner ??
      approved.blocks['160'] ??
      approved.blocks['80'] ??
      null;
    if (target) {
      const similarity = tokenSimilarity(description, target);
      checks.push(
        check(
          'content',
          'content.approved-copy',
          similarity >= 0.85,
          3,
          similarity >= 0.85
            ? `copy matches approved fact master (similarity ${similarity.toFixed(2)})`
            : `copy drifted from approved fact master (similarity ${similarity.toFixed(2)})`,
          { similarity, approved: target },
        ),
      );
    }
    if (approved.canonicalUrls.length > 0) {
      const matches = approved.canonicalUrls.some((url) => sameUrl(url, context.listing.url));
      checks.push(
        check(
          'content',
          'content.canonical-approved',
          matches,
          1,
          matches ? 'pinned URL is an approved canonical URL' : 'pinned URL is not in the approved canonical URL set',
          { approved: approved.canonicalUrls },
        ),
      );
    }
  } else {
    checks.push(
      unjudged(
        'content',
        'content.approved-copy',
        3,
        'no-approved-copy',
        'no approved copy master available for this owner',
      ),
    );
  }

  if (context.previous) {
    // A refused or unreadable predecessor has no document to compare with: its `contentHash` is the hash
    // of an empty body (or an error shell), so comparing it reports "content changed" on a page that was
    // simply not read. Compare with the last check that served a document instead; when there is none,
    // this row says the check is the baseline rather than claiming a change it never measured.
    const baseline = context.contentBaseline === undefined ? context.previous : context.contentBaseline;
    const readable = baseline && servesContent(baseline) && servesContent(context.observation);
    if (!readable) {
      checks.push(
        check(
          'content',
          'content.page-stable',
          // Informational, not a grade: no comparison was possible, which is neither health nor change.
          true,
          0,
          baseline && servesContent(context.observation)
            ? 'no readable earlier check to compare with: this check is the page baseline'
            : 'the previous check read no document, and there is no earlier readable check to compare with',
          { changed: null, previousStatus: context.previous.httpStatus },
        ),
      );
    } else {
      // Change is information, not health: the drift report carries severity. Weight 0 keeps it out of
      // the score so a re-check does not silently move it. The verdict comes from `pageStability` over
      // the same baseline the drift report uses, so the sentence, the evidence and the report the
      // sentence points at cannot disagree (a nonce is not a page that changed).
      const stability = pageStability(baseline, context.observation);
      // `contentBaseline` comes from the store, so it is a different object than `previous` even when it
      // is the same row: compare identities, never references.
      const sameBaseline = baseline.id === context.previous.id;
      checks.push(
        check(
          'content',
          'content.page-stable',
          true,
          0,
          stability.changed
            ? sameBaseline
              ? 'page content changed since the previous check (informational; see drift)'
              : 'page content changed since the last readable check (informational; see drift)'
            : stability.bodyChanged
              ? 'the response body changed but nothing the page says did — a nonce, timestamp or cache-buster (informational; drift has no changes)'
              : sameBaseline
                ? 'page unchanged since previous check'
                : 'page unchanged since the last readable check',
          {
            changed: stability.changed,
            bodyChanged: stability.bodyChanged,
            fields: stability.fields,
            from: baseline.contentHash,
            to: context.observation.contentHash,
            ...(sameBaseline ? {} : { comparedWith: baseline.id }),
          },
        ),
      );
    }
  }

  return checks;
}

export function performanceChecks(context: HealthContext): HealthCheck[] {
  const sample = context.performance;
  if (!sample) {
    return [
      unjudged(
        'performance',
        'performance.sample',
        1,
        'no-performance-provider',
        'no performance provider configured: trend unknown, never counted as unhealthy',
      ),
    ];
  }
  const checks: HealthCheck[] = [];
  checks.push(
    check(
      'performance',
      'performance.referral-sessions',
      sample.referralSessions > 0,
      2,
      `${sample.referralSessions} referral sessions in ${sample.windowDays} days`,
      { referralSessions: sample.referralSessions, windowDays: sample.windowDays },
    ),
  );
  checks.push(
    check(
      'performance',
      'performance.conversions',
      sample.conversions > 0,
      1,
      `${sample.conversions} conversions attributed`,
      { conversions: sample.conversions },
    ),
  );
  return checks;
}

/* ------------------------------------------------------------------ scoring */

/**
 * The description a surface accepts, read off `ProgramRules.descriptionLengths`.
 *
 * The field is a *range*: `[min]` means a floor with no ceiling, `[min, max]` means a floor and a
 * ceiling (every profile in `TYPE_PROFILES` declares it that way — an 80–160 char directory blurb, a
 * 40–160 marketplace tagline, an 80–4000 app-store description). Reporting the field as a list of
 * "accepted counts" would make a 132-char blurb unacceptable to a 80–160 form, which is not what the
 * profiles mean; reading only `lengths[0]` (what the row did until this was measured) makes a
 * 1,379-char blurb pass a 160-char ceiling. Neither is the contract.
 *
 * More than two distinct counts is not a floor/ceiling pair this build can grade, so it returns
 * `null` — the row says so rather than inventing a rule. Non-finite or negative counts are refused
 * the same way.
 */
export function descriptionBounds(lengths: number[]): { min: number; max: number | null } | null {
  const valid = lengths.every((value) => Number.isFinite(value) && value >= 0);
  if (!valid) return null;
  const distinct = [...new Set(lengths)].sort((a, b) => a - b);
  if (distinct.length === 0 || distinct.length > 2) return null;
  return { min: distinct[0] as number, max: distinct.length === 2 ? (distinct[1] as number) : null };
}

export interface ScoreOptions {
  /** Performance ranks the feed but must never mark a listing unhealthy. */
  allowUnhealthy?: boolean;
  now?: () => Date;
}

export function scoreAxis(
  axis: HealthAxis,
  checks: HealthCheck[],
  options: ScoreOptions = {},
): HealthScore {
  // The funnel every score passes through: an inapplicable check without a named reason, an
  // applicable one carrying a reason, a duplicate id, or an empty axis is a programming error,
  // not a low score. See src/core/honesty.ts and `pnpm proof:honest`.
  assertHonestChecks(axis, checks);

  const applicable = checks.filter((c) => c.ok !== null);
  const totalWeight = applicable.reduce((sum, c) => sum + c.weight, 0);
  const passedWeight = applicable.filter((c) => c.ok === true).reduce((sum, c) => sum + c.weight, 0);
  const score = totalWeight === 0 ? null : Math.round((passedWeight / totalWeight) * 100);

  const blocked = checks.some((c) => c.blocked === true);
  // A check nobody could answer is not a check that passed. `ok: null` is excluded from the score so
  // the arithmetic is fair, but it also means the axis must not be called healthy: every consumer of
  // the axis status (CLI, REST, MCP, the next-step derivation) reads it as "a required claim holds".
  const unmeasured = checks.filter((c) => c.ok === null && c.inapplicable !== true);
  let status: HealthStatus;
  if (blocked) status = 'blocked';
  else if (score === null) status = 'unknown';
  else if (score >= 90) status = unmeasured.length > 0 ? 'unknown' : 'healthy';
  else if (score >= 60) status = 'degraded';
  else status = 'unhealthy';

  if (status === 'unhealthy' && options.allowUnhealthy === false) status = 'degraded';

  return {
    listingId: '',
    observationId: '',
    axis,
    // A blocked or unknown axis has no score: we did not see enough to grade it.
    score: status === 'blocked' || status === 'unknown' ? null : score,
    status,
    checks,
    computedAt: (options.now?.() ?? new Date()).toISOString(),
  };
}

/** Three independent scores. Never one number. */
export function computeHealth(context: HealthContext): HealthScore[] {
  const now = context.now ?? (() => new Date());
  const scores = [
    scoreAxis('allowed', allowedChecks(context), { now }),
    scoreAxis('content', contentChecks(context), { now }),
    scoreAxis('performance', performanceChecks(context), { now, allowUnhealthy: false }),
  ];
  return scores.map((score) => ({
    ...score,
    listingId: context.listing.id,
    observationId: context.observation.id,
  }));
}

export function healthSummary(scores: HealthScore[]): Record<HealthAxis, HealthStatus> {
  const summary: Record<HealthAxis, HealthStatus> = {
    allowed: 'unknown',
    content: 'unknown',
    performance: 'unknown',
  };
  for (const score of scores) summary[score.axis] = score.status;
  return summary;
}

/**
 * One sentence for the links a check was not allowed to read: `ok: null` is not a pass and not a
 * failure, so the row says which refusal it was and how many.
 */
function refusalSummary(refused: LinkResolution[]): string {
  const count = (reason: LinkResolution['reason']) => refused.filter((link) => link.reason === reason).length;
  const parts: string[] = [];
  const robots = count('robots');
  if (robots) parts.push(`${robots} link(s) refused by robots.txt (never requested)`);
  const access = count('access-refused');
  if (access) parts.push(`${access} link(s) behind an access wall (401/403/451/sign-in)`);
  const failed = count('checker-failed');
  if (failed) parts.push(`${failed} link(s) not checked: the link check itself failed`);
  const other = refused.length - robots - access - failed;
  if (other > 0) parts.push(`${other} link(s) not resolved from here`);
  return parts.join(', ');
}

function refusedJson(refused: LinkResolution[]): Array<{ url: string; status: number | null; reason?: string }> {
  return refused.map((link) =>
    link.reason === undefined
      ? { url: link.url, status: link.status }
      : { url: link.url, status: link.status, reason: link.reason },
  );
}

function dedupeStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

function safePath(url: string): string | null {
  try {
    const path = new URL(url).pathname.replace(/\/+$/, '');
    return path === '' ? '/' : path;
  } catch {
    return null;
  }
}

function depth(path: string): number {
  return path.split('/').filter(Boolean).length;
}
