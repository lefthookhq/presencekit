/**
 * The canonical profile: one definition of what the company wants said about itself, and the
 * per-place mapping that turns it into what a specific listing surface will accept.
 *
 * Canonical rules have two parts:
 *
 *   identity   — top level. Who we are, in the lengths and shapes the web asks for, plus the claims
 *                we are willing to make and the assets we can prove.
 *   places     — per listing place. What THAT surface requires: which description length it shows,
 *                its category taxonomy, its logo dimensions, the claims its rules forbid.
 *
 * Everything the health axes grade resolves through `effectiveCanonical()`, so a listing is never
 * graded against a rule nobody wrote down. A place with no mapping inherits the identity defaults —
 * silence is not a rule.
 */

import type { Listing, ListingFact, ListingType } from './types.js';

/** A claim we are willing to make, with the proof of it. */
export interface CanonicalClaim {
  id: string;
  text: string;
  /** Where the claim comes from (a doc, a certification, a customer count). */
  evidence: string;
  /** Claims a directory must not receive (partner-program rules, positioning we reserve). */
  prohibitedIn?: string[];
}

export interface CanonicalAsset {
  label: string;
  url: string;
  width: number;
  height: number;
}

/** Top level: the same facts everywhere, in the lengths surfaces actually render. */
export interface CanonicalIdentity {
  name: string;
  /** One line, no period: the sentence under the wordmark. */
  tagline: string;
  /** The positioning sentence. */
  positioning: string;
  /** Description by target character count. Every value must be a whole sentence. */
  descriptions: Record<string, string>;
  /** The short claim we use when a surface allows a single line. */
  oneLiner: string;
  categories: string[];
  claims: CanonicalClaim[];
  canonicalUrls: string[];
  assets: CanonicalAsset[];
  /** Links a listing may carry, by label. */
  links: Record<string, string>;
}

/** Per place: what this surface requires and what it forbids. */
export interface CanonicalPlace {
  /** Human name for the surface ("Connector app directory"). */
  name: string;
  /** Listing type this place maps to, if the URL classifier cannot tell. */
  type?: ListingType;
  /** Description length this surface renders; the writer picks the nearest block. */
  descriptionLength?: number;
  /** Fields the surface rejects the submission without. */
  requiredFields?: string[];
  /** The surface's own taxonomy, in its own words. */
  categories?: string[];
  logoMinPx?: number;
  /** Claim ids this place must not receive. */
  prohibitedClaims?: string[];
  /** Free-form notes for whoever writes the submission. */
  notes?: string;
  /** URLs this profile claims for the place, when they differ from the pinned one. */
  listingUrls?: string[];
}

export interface CanonicalProfile {
  /** Owner this profile belongs to (opaque, from the identity port). */
  ownerId: string;
  identity: CanonicalIdentity;
  places: Record<string, CanonicalPlace>;
  /** ISO timestamp of when a human last approved this profile. */
  approvedAt?: string;
}

/** What a listing is actually graded against, after identity + place are combined. */
export interface EffectiveCanonical {
  placeName: string | null;
  /** The exact description block the surface renders, and its target length. */
  description: { target: number; text: string } | null;
  oneLiner: string;
  requiredFields: string[];
  categories: string[];
  logoMinPx: number | null;
  claims: CanonicalClaim[];
  prohibitedClaims: string[];
  canonicalUrls: string[];
  /** The identity as a `ListingFact`, for the existing approved-copy check. */
  listingFact: ListingFact;
}

const DEFAULT_REQUIRED = ['name', 'description'];

/** Nearest description block at or below the target, else the shortest one available. */
export function descriptionFor(identity: CanonicalIdentity, target: number | null): { target: number; text: string } | null {
  const blocks = Object.entries(identity.descriptions)
    .map(([length, text]) => ({ target: Number(length), text }))
    .filter((block) => Number.isFinite(block.target) && block.text.trim().length > 0)
    .sort((a, b) => a.target - b.target);
  if (blocks.length === 0) return null;
  if (target === null) return blocks[0] ?? null;
  const under = blocks.filter((block) => block.target <= target);
  return under.at(-1) ?? blocks[0] ?? null;
}

/**
 * Resolve identity + the listing's place into the rules that apply. The place is found by its
 * mapped URLs first, then by the listing's type, so one profile can cover several surfaces of the
 * same shape without naming every URL.
 */
export function effectiveCanonical(profile: CanonicalProfile, listing: Listing): EffectiveCanonical {
  const { identity, places } = profile;
  const place =
    Object.values(places).find((candidate) => candidate.listingUrls?.some((url) => sameUrl(url, listing.url))) ??
    Object.values(places).find((candidate) => candidate.type && candidate.type === listing.type) ??
    null;

  const description = descriptionFor(identity, place?.descriptionLength ?? null);
  const prohibited = new Set([...(place?.prohibitedClaims ?? [])]);
  const claims = identity.claims.filter((claim) => {
    if (prohibited.has(claim.id)) return false;
    if (claim.prohibitedIn?.some((marker) => markerMatches(marker, place, listing))) return false;
    return true;
  });

  return {
    placeName: place?.name ?? null,
    description,
    oneLiner: identity.oneLiner,
    requiredFields: place?.requiredFields ?? DEFAULT_REQUIRED,
    categories: place?.categories?.length ? place.categories : identity.categories,
    logoMinPx: place?.logoMinPx ?? null,
    claims,
    prohibitedClaims: [...prohibited],
    canonicalUrls: place?.listingUrls?.length ? place.listingUrls : identity.canonicalUrls,
    listingFact: {
      oneLiner: identity.oneLiner,
      blocks: identity.descriptions,
      claims: identity.claims.map((claim) => ({ claim: claim.text, source: claim.evidence })),
      canonicalUrls: place?.listingUrls?.length ? place.listingUrls : identity.canonicalUrls,
      logos: Object.fromEntries(identity.assets.map((asset) => [asset.label, asset.url])),
    },
  };
}

function markerMatches(marker: string, place: CanonicalPlace | null, listing: Listing): boolean {
  const haystack = [place?.name, listing.type, listing.url].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(marker.toLowerCase());
}

function sameUrl(a: string, b: string): boolean {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.host.replace(/^www\./, '') === right.host.replace(/^www\./, '') && left.pathname.replace(/\/+$/, '') === right.pathname.replace(/\/+$/, '');
  } catch {
    return a === b;
  }
}

/** Structural validation, because a typo in a length silently changes what every listing is graded on. */
export function validateProfile(profile: CanonicalProfile): string[] {
  const problems: string[] = [];
  if (!profile.ownerId) problems.push('ownerId is required');
  const identity = profile.identity;
  if (!identity?.name) problems.push('identity.name is required');
  if (!identity?.oneLiner) problems.push('identity.oneLiner is required');
  if (!identity?.descriptions || Object.keys(identity.descriptions).length === 0) {
    problems.push('identity.descriptions needs at least one length block');
  }
  for (const [length, text] of Object.entries(identity?.descriptions ?? {})) {
    const target = Number(length);
    if (!Number.isFinite(target) || target < 20) problems.push(`descriptions["${length}"] is not a usable length`);
    if (typeof text !== 'string' || text.trim().length === 0) problems.push(`descriptions["${length}"] is empty`);
    if (target && text.length > target) {
      problems.push(`descriptions["${length}"] is ${text.length} chars, over its own target`);
    }
    if (target && text.length < target * 0.8) {
      problems.push(`descriptions["${length}"] is ${text.length} chars against a ${target}-char target`);
    }
  }
  const claimIds = new Set<string>();
  for (const claim of identity?.claims ?? []) {
    if (!claim.id || !claim.text) problems.push('every claim needs an id and text');
    if (claimIds.has(claim.id)) problems.push(`duplicate claim id ${claim.id}`);
    claimIds.add(claim.id);
    if (!claim.evidence) problems.push(`claim ${claim.id} has no evidence`);
  }
  for (const [key, place] of Object.entries(profile.places ?? {})) {
    if (!place.name) problems.push(`places["${key}"] needs a name`);
    for (const id of place.prohibitedClaims ?? []) {
      if (!claimIds.has(id)) problems.push(`places["${key}"] prohibits unknown claim ${id}`);
    }
    if (place.descriptionLength) {
      const longest = Math.max(
        ...Object.entries(identity?.descriptions ?? {}).map(([length]) => Number(length)).filter(Number.isFinite),
      );
      if (!Number.isFinite(longest)) {
        problems.push(`places["${key}"] asks for ${place.descriptionLength} chars and no block exists`);
      } else if (place.descriptionLength > longest) {
        problems.push(
          `places["${key}"] asks for ${place.descriptionLength} chars and the longest block is ${longest}`,
        );
      }
    }
  }
  return problems;
}
