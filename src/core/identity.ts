/**
 * Observation identity: is this document *this listing*?
 *
 * A pinned URL answers 200 long after it stops being our page: the site recycles the path for
 * another company's profile, or the deep link falls back to a generic "find a partner" shell. The
 * check then grades that page as if it were the listing — measured before this module existed: a
 * URL that started serving "Globex Corporation" read `content: healthy (100)` and reported the real
 * listing's name, title, description and claims as *material changes*, and a generic shell did the
 * same with four changes including its link list. Those are corrections proposed from somebody
 * else's page.
 *
 * The kernel has no opinion about whose name is whose, so identity is a **port**: the host supplies
 * the expectation (its approved name, its aliases, and the names the surface uses for itself) and
 * this module decides, deterministically, from what the document says. Nothing here is a vendor
 * rule, an inference about the customer, or a network call — and a kit with no policy configured
 * records nothing and behaves exactly as it did.
 *
 * **A page has one subject.** Only the page's own claim answers "whose page is this": its
 * `facts.name` (og:site_name, JSON-LD name, its first heading or the head of its title), then — when
 * that claim is the *surface's* own name, i.e. site branding rather than a listing — its leading
 * heading, then its whole title. Nothing further. A heading elsewhere on the page is a mention:
 * "Related listings: Acme Widgets" in a directory's sidebar, a partner logo wall, a footer. Measured
 * before this rule existed: appending one `<h2>Acme Widgets</h2>` to a real Globex profile — or to a
 * generic directory shell — flipped both to `confirmed`, because the check searched every heading
 * for a match and a mention on somebody else's page was read as a claim that the page was ours.
 */

import type { IdentityExpectation, IdentityPolicy, Listing, ListingFacts, ObservationIdentity } from './types.js';

/**
 * The comparison form of a name: case, accents, brand marks and punctuation are not what a name
 * says. `Acme Widgets®, Inc.` and `acme widgets inc` are one identity; `acme widgets global` is a
 * different string, and staying a different string is the point.
 */
export function normalizeIdentityName(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** A policy that holds no expectations: it judges nothing and records nothing. */
export const nullIdentityPolicy: IdentityPolicy = {
  name: 'none',
  expectation: () => null,
};

/**
 * The deterministic policy the kit ships: the host answers "what is this listing called, and what
 * else has it been called" and this reads the document against that answer. It is deliberately the
 * only judgement the kit makes — an exact match on a whole name or alias — because a fuzzy score
 * would be the kernel inventing an identity.
 */
export function expectationIdentityPolicy(options: {
  name?: string;
  expectation: (listing: Listing) => IdentityExpectation | null | Promise<IdentityExpectation | null>;
}): IdentityPolicy {
  return {
    name: options.name ?? 'expectation',
    expectation: options.expectation,
  };
}

export interface IdentityJudgementInput {
  expectation: IdentityExpectation;
  facts: ListingFacts;
  /** The policy's name, carried onto the observation for review. */
  policy: string;
}

/** A name the page carries, and how strong a claim about its subject that name is. */
interface IdentityClaim {
  /** `name` is the page's own subject, `heading` its leading heading, `title` its whole title. */
  source: 'name' | 'heading' | 'title';
  value: string;
}

/**
 * Judge one document against one expectation. Pure and deterministic: the same facts and the same
 * expectation always answer the same verdict, and every verdict carries the reason (what the page
 * said, what was expected) a reviewer needs to overrule it.
 */
export function judgeIdentity({ expectation, facts, policy }: IdentityJudgementInput): ObservationIdentity {
  const expected = expectation.name ?? '';
  const expectedKey = normalizeIdentityName(expected);
  const aliases = (expectation.aliases ?? []).filter((alias) => normalizeIdentityName(alias).length > 0);
  const shellNames = (expectation.shellNames ?? []).filter((name) => normalizeIdentityName(name).length > 0);
  const shellKeys = new Set(shellNames.map((name) => normalizeIdentityName(name)));
  const isSurface = (claim: IdentityClaim) => shellKeys.has(normalizeIdentityName(claim.value));

  const claim = (source: IdentityClaim['source'], value: unknown): IdentityClaim | null =>
    typeof value === 'string' && normalizeIdentityName(value).length > 0 ? { source, value } : null;
  // The page's own claim about whose page it is — never a flat sweep of every heading. `facts.name`
  // is what the document says it is; when that is the surface's own name (site branding), the
  // listing-level claim is the leading heading, and then the whole title. A heading further down the
  // page is a mention and is compared to nothing.
  const claims = [claim('name', facts.name), claim('heading', facts.headings[0]), claim('title', facts.title)].filter(
    (value): value is IdentityClaim => value !== null,
  );
  const subject = claims.find((candidate) => !isSurface(candidate)) ?? null;
  const surface = claims.find(isSurface) ?? null;
  // A mention of this listing's name — or of an approved alias — anywhere else on the page: evidence
  // a reviewer needs, and never a confirmation.
  const nameKeyOf = (value: string) => normalizeIdentityName(value);
  const aliasKeys = new Map(aliases.map((alias) => [normalizeIdentityName(alias), alias]));
  const subjectKey = subject ? nameKeyOf(subject.value) : '';
  const mentions: IdentityClaim[] = [];
  const mentionKeys = new Set<string>();
  for (const candidate of [
    ...claims,
    ...facts.headings.slice(1).map((value): IdentityClaim => ({ source: 'heading', value })),
  ]) {
    const key = nameKeyOf(candidate.value);
    const id = `${candidate.source}:${key}`;
    if (!key || key === subjectKey || mentionKeys.has(id)) continue;
    if (key === expectedKey || aliasKeys.has(key)) {
      mentionKeys.add(id);
      mentions.push(candidate);
    }
  }
  const candidates = claims.map((candidate) => candidate.value);
  const seen = facts.name ?? candidates[0] ?? null;
  const evidence: Record<string, unknown> = {
    policy,
    expected,
    aliases,
    shellNames,
    seen,
    subject: subject?.value ?? null,
    subjectSource: subject?.source ?? null,
    candidates,
    mentions: mentions.map((mention) => ({ source: mention.source, value: mention.value })),
  };

  if (expectedKey.length === 0) {
    return {
      verdict: 'unknown',
      policy,
      reason: 'the identity policy supplied no name for this listing, so the page cannot be confirmed as it',
      matched: null,
      seen,
      evidence,
    };
  }

  const nameKey = (value: string) => normalizeIdentityName(value);
  if (subject && nameKey(subject.value) === expectedKey) {
    return {
      verdict: 'confirmed',
      policy,
      reason: `the page names this listing: "${subject.value}"`,
      matched: subject.value,
      seen,
      evidence,
    };
  }

  if (subject) {
    const matchedAlias = aliasKeys.get(nameKey(subject.value));
    if (matchedAlias) {
      return {
        verdict: 'alias',
        policy,
        reason: `the page names an approved alias of this listing: "${subject.value}" (expected "${expected}")`,
        matched: subject.value,
        seen,
        evidence,
      };
    }
  }

  // A page that names the surface itself, or names nothing at all, carries no listing identity: it
  // is a shell, and "which listing is this" has no answer. That is uncertainty, not a finding. A
  // page whose leading claim is the surface's own name is still judged above when that claim or its
  // heading is *this listing* — site branding around a real profile — but an unmatched name anywhere
  // on such a page is a listing the surface mentions, not the subject of the page.
  if (surface) {
    return {
      verdict: 'unknown',
      policy,
      reason: `the page carries the surface's own identity ("${surface.value}"), not a listing's — a generic page cannot confirm which listing it is`,
      matched: null,
      seen,
      evidence,
    };
  }
  if (!subject) {
    return {
      verdict: 'unknown',
      policy,
      reason: `the page names no listing at all (no name, heading or title to compare with "${expected}")`,
      matched: null,
      seen: null,
      evidence,
    };
  }

  return {
    verdict: 'unrelated',
    policy,
    reason: mentions.length
      ? `the page names "${subject.value}" as its subject, not this listing ("${expected}") — this listing's name appears only in a mention`
      : `the page names "${subject.value}", not this listing ("${expected}")`,
    matched: null,
    seen,
    evidence,
  };
}

/**
 * An `unrelated` or `unknown` document read *a* page, not *this listing's* page. Every rule that
 * grades facts, every drift comparison and every content baseline asks this one question, so they
 * cannot disagree when the status carries no document.
 */
export function identityBlocksFacts(
  identity: { verdict: ObservationIdentity['verdict'] } | null | undefined,
): boolean {
  return identity?.verdict === 'unrelated' || identity?.verdict === 'unknown';
}
