import type { ListingType, ProgramRules } from './types.js';

/**
 * Per-type check profiles.
 *
 * The `allowed` axis grades a page against *a directory's submission rules* — and those rules are
 * not universal. A partner directory asks for an 80–160 char blurb; a marketplace app listing asks
 * for a short tagline; a review site asks the vendor for nothing at all, because the reviewer writes
 * the copy. Grading every surface with the directory profile made a quarter of real vendor program
 * pages fail a rule their surface never had: the default was wrong, not the rows.
 *
 * A profile is a *default*, never a lock. `ProgramRulesProvider` still wins when a host knows the
 * real rules for one specific program; the engine passes that result in as `context.rules` and it
 * replaces the profile wholesale (`rulesFor`).
 *
 * `canonical` is deliberately not a required field for any type: no program can require a page's
 * `<link rel="canonical">`, and its absence is already reported honestly by
 * `content.canonical-matches` (`ok: null` + `inapplicable` — "no canonical link on the page, so there
 * is nothing to compare with the pinned URL"). Listing it as a
 * required program field turned a page-hygiene signal into a false failure.
 */
const PARTNER_DIRECTORY_PROFILE: ProgramRules = {
  programUrl: null,
  shape: 'tech',
  requiredFields: ['name', 'description'],
  bannedClaimPatterns: [],
  /** An 80-char blurb with a 160-char ceiling is the common directory submission form. */
  descriptionLengths: [80, 160],
  logoMinPx: 512,
};

export const TYPE_PROFILES: Record<ListingType, ProgramRules> = {
  partner_directory: PARTNER_DIRECTORY_PROFILE,
  industry_directory: PARTNER_DIRECTORY_PROFILE,
  marketplace: {
    programUrl: null,
    shape: 'tech',
    requiredFields: ['name', 'description'],
    bannedClaimPatterns: [],
    /** Marketplace cards are shorter than directory blurbs: a 40-char tagline is a real listing. */
    descriptionLengths: [40, 160],
    logoMinPx: 512,
  },
  review_site: {
    programUrl: null,
    shape: 'unknown',
    requiredFields: ['name'],
    bannedClaimPatterns: [],
    /** The reviewer writes the profile copy; the vendor submits no description field at all. */
    descriptionLengths: [],
    logoMinPx: null,
  },
  app_store: {
    programUrl: null,
    shape: 'tech',
    requiredFields: ['name', 'description'],
    bannedClaimPatterns: [],
    /** Store listings carry a long description and a 1024px icon. */
    descriptionLengths: [80, 4000],
    logoMinPx: 1024,
  },
  other: {
    programUrl: null,
    shape: 'unknown',
    requiredFields: ['name'],
    bannedClaimPatterns: [],
    /**
     * Unknown shape: we do not know what this surface asks for, so we do not invent a copy rule.
     * The copy-length check reports `ok: null` with that reason instead of failing the page.
     */
    descriptionLengths: [],
    logoMinPx: null,
  },
};

/** Callers get their own arrays: a consumer mutating a profile must not poison the next listing. */
function copyRules(rules: ProgramRules): ProgramRules {
  return {
    ...rules,
    requiredFields: [...rules.requiredFields],
    bannedClaimPatterns: [...rules.bannedClaimPatterns],
    descriptionLengths: [...rules.descriptionLengths],
  };
}

/**
 * The listing-type vocabulary, derived from the profiles themselves.
 *
 * There is one table — `TYPE_PROFILES` — and this is its key list, not a second copy of it.
 * Before it existed, the six words lived in four places: this record, the MCP tool schema
 * (a hand-kept array), the CLI (an unchecked `as ListingType` cast), and the REST import body
 * (also a cast). Only the MCP schema was checked, so an unknown word travelled the other three
 * doors unexamined: `import --type bogus` stored a listing whose type is `bogus` (graded by the
 * `other` profile, silently), and `list --type bogus` then displayed it as a word of the
 * vocabulary. One table, read by every door, means a typo is refused rather than stored.
 */
export const LISTING_TYPES = Object.keys(TYPE_PROFILES) as ListingType[];

/** Is this a word the vocabulary knows? The one predicate every door uses. */
export function isListingType(value: unknown): value is ListingType {
  return typeof value === 'string' && (LISTING_TYPES as string[]).includes(value);
}

/**
 * A type the kernel cannot accept is a usage error, not a grading default: it is checked before
 * anything is fetched or written, so an unknown word can never reach a stored listing. The class
 * (rather than a bare Error) is what lets the CLI answer it as one line + exit 2 and the REST door
 * answer it as a 400 — the same shape `InvalidUrlError` gives the URL door.
 */
export class InvalidTypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTypeError';
  }
}

/**
 * The one sentence every door says about a type it cannot accept. Names the words — a refusal a
 * reader cannot act on is a refusal that turns into a guess.
 */
export function typeRefusal(value: unknown): string {
  const shown = typeof value === 'string' ? JSON.stringify(value) : String(value);
  return `${shown} is not a listing type — use one of: ${LISTING_TYPES.join(', ')}`;
}

/**
 * The default profile for a listing type. Never null: a *stored* row with an unknown type (written
 * before the vocabulary was enforced, or by a host that wrote it directly) still grades as `other`
 * rather than throwing — reading is more forgiving than writing on purpose.
 */
export function profileFor(type: ListingType): ProgramRules {
  return copyRules(TYPE_PROFILES[type] ?? TYPE_PROFILES.other);
}

/**
 * The rules in force for one listing: a provider's rules replace the type profile wholesale;
 * otherwise the type's default profile applies.
 */
export function rulesFor(type: ListingType, override?: ProgramRules | null): ProgramRules {
  return override ? copyRules(override) : profileFor(type);
}
