import { createHash } from 'node:crypto';
import type { ListingFacts } from './types.js';

/* ------------------------------------------------------------------ text */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
};

export function decodeEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(parseInt(dec, 10)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (match, name: string) => {
      const hit = NAMED_ENTITIES[name.toLowerCase()];
      return hit ?? match;
    });
}

function safeCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

export function collapse(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

export function stripTags(input: string): string {
  return collapse(decodeEntities(input.replace(/<[^>]*>/g, ' ')));
}

/** Readable text of a page: scripts, styles, templates and svg removed. */
export function htmlToText(html: string): string {
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(p|div|br|li|tr|h[1-6]|section|article|header|footer|ul|ol|table)\b[^>]*>/gi, ' \n ');
  const text = stripTags(withoutBlocks);
  return collapse(text.replace(/\s*\n\s*/g, '\n'));
}

export function sentencesOf(text: string): string[] {
  const flat = collapse(text);
  const parts = flat.split(/(?<=[.!?])\s+(?=[A-Z0-9"'“])/);
  return parts.map((s) => collapse(s)).filter((s) => s.length > 0);
}

/* ------------------------------------------------------------------ markup */

export interface AttrMap {
  [name: string]: string;
}

export function parseAttributes(source: string): AttrMap {
  const attrs: AttrMap = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const name = match[1]?.toLowerCase();
    if (!name) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (!(name in attrs)) attrs[name] = decodeEntities(value);
  }
  return attrs;
}

interface MetaTag {
  attrs: AttrMap;
}

function collectMeta(html: string): MetaTag[] {
  const out: MetaTag[] = [];
  const re = /<meta\b([^>]*?)\/?>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) out.push({ attrs: parseAttributes(match[1] ?? '') });
  return out;
}

function metaContent(metas: MetaTag[], key: string, value: string): string | null {
  for (const meta of metas) {
    const k = (meta.attrs[key] ?? '').toLowerCase();
    if (k === value) {
      const content = collapse(meta.attrs.content ?? '');
      if (content) return content;
    }
  }
  return null;
}

export function absoluteUrl(href: string, base: string): string | null {
  const raw = href.trim();
  if (!raw) return null;
  if (/^(mailto:|tel:|javascript:|data:|#)/i.test(raw)) return null;
  try {
    const url = new URL(raw, base);
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

export interface JsonLdNode {
  types: string[];
  name: string | null;
  description: string | null;
  categories: string[];
}

function collectJsonLd(html: string): JsonLdNode[] {
  const nodes: JsonLdNode[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttributes(match[1] ?? '');
    if ((attrs.type ?? '').toLowerCase() !== 'application/ld+json') continue;
    const body = (match[2] ?? '').trim();
    if (!body) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    walkJsonLd(parsed, nodes, 0);
  }
  return nodes;
}

function walkJsonLd(value: unknown, out: JsonLdNode[], depth: number): void {
  if (depth > 6 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walkJsonLd(item, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  const rawType = record['@type'];
  const types = Array.isArray(rawType)
    ? rawType.filter((t): t is string => typeof t === 'string')
    : typeof rawType === 'string'
      ? [rawType]
      : [];
  const categories: string[] = [];
  if (typeof record.category === 'string') categories.push(record.category);
  if (typeof record.articleSection === 'string') categories.push(record.articleSection);
  const about = record.about;
  if (typeof about === 'string') categories.push(about);
  if (about && typeof about === 'object' && !Array.isArray(about)) {
    const name = (about as Record<string, unknown>).name;
    if (typeof name === 'string') categories.push(name);
  }
  out.push({
    types,
    name: typeof record.name === 'string' ? collapse(record.name) : null,
    description: typeof record.description === 'string' ? collapse(record.description) : null,
    categories: categories.map(collapse).filter(Boolean),
  });
  for (const key of ['@graph', 'mainEntity', 'itemListElement', 'author', 'publisher', 'item']) {
    if (key in record) walkJsonLd(record[key], out, depth + 1);
  }
}

/* ------------------------------------------------------------------ facts */

const CLAIM_HINTS =
  /(integrat|partner|certified|award|trusted|leader|platform|support|works with|built for|used by|thousands|customers|compliant|secure|soc ?2|iso ?27001|gdpr)/i;

const TITLE_SPLIT = /\s+[|\-–—·•:]\s+/;

export interface ExtractOptions {
  /** Used to resolve relative links. Defaults to the document's `<base href>`, then the page URL. */
  baseUrl?: string;
  /** Cap on collected claims. */
  maxClaims?: number;
}

/**
 * The URL relative references resolve against, the way a browser decides it: the first
 * `<base href>` in the document, resolved against the page URL (HTML allows a relative one).
 * A `<base>` with no href (`<base target="_blank">`) says nothing about URLs; a base that does not
 * parse, or that names a scheme the kernel cannot fetch, leaves the page URL in place.
 */
export function documentBase(html: string, pageUrl: string): string {
  const re = /<base\b([^>]*?)\/?>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const href = (parseAttributes(match[1] ?? '').href ?? '').trim();
    if (!href) continue; // <base target="…"> sets no base URL
    try {
      const base = new URL(href, pageUrl);
      if (base.protocol !== 'http:' && base.protocol !== 'https:') return pageUrl;
      base.hash = '';
      return base.toString();
    } catch {
      return pageUrl;
    }
  }
  return pageUrl;
}

/** Distil what a page says. Pure: no network, no clock, no store. */
export function extractFacts(html: string, url: string, options: ExtractOptions = {}): ListingFacts {
  const base = options.baseUrl ?? documentBase(html, url);
  const maxClaims = options.maxClaims ?? 12;
  const metas = collectMeta(html);
  const jsonLd = collectJsonLd(html);

  const rawTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
  const title = stripTags(rawTitle) || null;

  const ogTitle = metaContent(metas, 'property', 'og:title');
  const ogSiteName = metaContent(metas, 'property', 'og:site_name');
  const metaDescription =
    metaContent(metas, 'name', 'description') ??
    metaContent(metas, 'property', 'og:description') ??
    metaContent(metas, 'name', 'twitter:description') ??
    metaContent(metas, 'property', 'twitter:description');

  const h1s: string[] = [];
  const h2s: string[] = [];
  for (const level of ['h1', 'h2', 'h3'] as const) {
    const re = new RegExp(`<${level}\\b[^>]*>([\\s\\S]*?)<\\/${level}>`, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
      const text = stripTags(match[1] ?? '');
      if (!text) continue;
      if (level === 'h1') h1s.push(text);
      else h2s.push(text);
    }
  }
  const headings = dedupe([...h1s, ...h2s]).slice(0, 20);

  const canonicalHref = (() => {
    const re = /<link\b([^>]*?)\/?>/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
      const attrs = parseAttributes(match[1] ?? '');
      if ((attrs.rel ?? '').toLowerCase().split(/\s+/).includes('canonical') && attrs.href) {
        return absoluteUrl(attrs.href, base);
      }
    }
    return null;
  })();

  const links: string[] = [];
  const linkTexts: string[] = [];
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let anchor: RegExpExecArray | null;
  while ((anchor = anchorRe.exec(html)) !== null) {
    const attrs = parseAttributes(anchor[1] ?? '');
    const resolved = absoluteUrl(attrs.href ?? '', base);
    if (resolved) links.push(resolved);
    const text = stripTags(anchor[2] ?? '');
    if (text) linkTexts.push(text);
  }

  const images: string[] = [];
  const ogImage = metaContent(metas, 'property', 'og:image');
  if (ogImage) {
    const resolved = absoluteUrl(ogImage, base);
    if (resolved) images.push(resolved);
  }
  const imgRe = /<img\b([^>]*?)\/?>/gi;
  let img: RegExpExecArray | null;
  while ((img = imgRe.exec(html)) !== null) {
    const attrs = parseAttributes(img[1] ?? '');
    const resolved = absoluteUrl(attrs.src ?? attrs['data-src'] ?? '', base);
    if (resolved) images.push(resolved);
  }

  const text = htmlToText(html);
  const jsonLdName = firstNonNull(jsonLd.map((n) => n.name));
  const jsonLdDescription = firstNonNull(jsonLd.map((n) => n.description));

  const name =
    ogSiteName ??
    jsonLdName ??
    h1s[0] ??
    (title ? collapse(title.split(TITLE_SPLIT)[0] ?? title) : null) ??
    ogTitle;

  const description = truncate(
    metaDescription ?? jsonLdDescription ?? firstParagraph(html) ?? null,
    2000,
  );

  const categories = dedupe([
    ...jsonLd.flatMap((n) => n.categories),
    metaContent(metas, 'name', 'article:section') ?? '',
    ...breadcrumbTexts(html),
  ]).slice(0, 12);

  const claims = dedupe(
    [...sentencesOf(description ?? ''), ...sentencesOf(text)]
      .filter((s) => s.length >= 20 && s.length <= 300)
      .filter((s) => CLAIM_HINTS.test(s)),
  ).slice(0, maxClaims);

  return {
    name: name ? collapse(name) : null,
    title,
    description,
    canonical: canonicalHref,
    headings,
    categories,
    claims,
    links: dedupe(links.map(urlIdentity)).sort(),
    images: dedupe(images.map(urlIdentity)),
    jsonLdTypes: dedupe(jsonLd.flatMap((n) => n.types)),
    lang: (() => {
      const htmlTag = /<html\b([^>]*)>/i.exec(html)?.[1];
      if (!htmlTag) return null;
      const lang = parseAttributes(htmlTag).lang;
      return lang ? collapse(lang) : null;
    })(),
  };
}

function firstParagraph(html: string): string | null {
  const match = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html);
  if (!match) return null;
  const text = stripTags(match[1] ?? '');
  return text.length >= 20 ? text : null;
}

function breadcrumbTexts(html: string): string[] {
  const out: string[] = [];
  const re = /<(nav|ol|ul)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const attrs = parseAttributes(match[2] ?? '');
    const label = `${attrs['aria-label'] ?? ''} ${attrs.class ?? ''} ${attrs.id ?? ''}`.toLowerCase();
    if (!label.includes('breadcrumb')) continue;
    const itemRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
    let item: RegExpExecArray | null;
    while ((item = itemRe.exec(match[3] ?? '')) !== null) {
      const text = stripTags(item[1] ?? '');
      if (text) out.push(text);
    }
  }
  return out;
}

function firstNonNull(values: Array<string | null>): string | null {
  for (const value of values) if (value) return value;
  return null;
}

export function dedupe(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

export function truncate(value: string | null, max: number): string | null {
  if (value === null) return null;
  const flat = collapse(value);
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** sha256 over a normalized copy of the HTML: whitespace churn does not move the hash. */
export function contentHash(html: string): string {
  const normalized = html.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * A URL the kernel cannot store: one sentence, no stack, safe to print.
 *
 * The kernel is URL-first, so a string that is not an absolute http(s) URL is a *usage* error, not a
 * fetch failure: nothing was pinned, and there is no listing to report it against. Every surface
 * (CLI, REST, MCP) answers with this sentence rather than a `TypeError` from `new URL`.
 */
export class InvalidUrlError extends Error {
  /** The offending input, credential-redacted and truncated: safe to log. */
  readonly input: string;
  private readonly raw: string;
  private readonly reason: string | undefined;

  constructor(input: string, reason?: string, context?: string) {
    const shown = redactUrl(input) || 'an empty string';
    const sentence = reason
      ? `${shown} is not an absolute http(s) URL — ${reason}`
      : `${shown} is not an absolute http(s) URL — write it in full (https://host/path), not a bare host or a relative path`;
    super(context ? `${context}: ${sentence}` : sentence);
    this.name = 'InvalidUrlError';
    this.input = shown;
    this.raw = input;
    this.reason = reason;
  }

  /** The same refusal, saying where it came from (a batch entry, a file row). */
  withContext(context: string): InvalidUrlError {
    return new InvalidUrlError(this.raw, this.reason, context);
  }
}

/** A URL with any `user:password@` replaced by `***`, truncated so a log line stays one line. */
export function redactUrl(input: string): string {
  const flat = input.replace(/\s+/g, ' ').trim();
  const shaded = flat.replace(/\/\/[^/?#\s]*@/, '//***@');
  return shaded.length <= 120 ? shaded : `${shaded.slice(0, 119)}…`;
}

/**
 * Is this string an absolute http(s) URL the kernel can pin? The single predicate every surface
 * uses, so no door can accept what another one refuses.
 */
export function isPinnableUrl(input: unknown): input is string {
  if (typeof input !== 'string') return false;
  try {
    normalizeUrl(input);
    return true;
  } catch {
    return false;
  }
}

/**
 * The kernel's sentence for a string it cannot pin: the specific reason when there is one (wrong
 * scheme, unparsable host), the remedy otherwise. Every surface prints this, so a door cannot
 * invent its own wording.
 */
export function urlRefusal(input: string): string {
  try {
    normalizeUrl(input);
  } catch (cause) {
    if (cause instanceof InvalidUrlError) return cause.message;
  }
  return new InvalidUrlError(input).message;
}

export function normalizeUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new InvalidUrlError(input);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InvalidUrlError(input, `only http and https pages can be pinned (this one is ${url.protocol})`);
  }
  url.hash = '';
  // Drop tracking params so the same listing pinned twice is one listing.
  const drop = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'fbclid'];
  for (const key of drop) url.searchParams.delete(key);
  const host = url.host.toLowerCase().replace(/^www\./, '');
  url.host = host;
  if (url.pathname !== '/' && url.pathname.endsWith('/')) url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString();
}

export function sameUrl(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  try {
    return normalizeUrl(a) === normalizeUrl(b);
  } catch {
    return a === b;
  }
}

/**
 * The identity of a link or an image URL: the same rule a pin uses. A page can write one target four
 * ways (`/a`, `/a/`, `/a?utm_source=…`, `https://www.<host>/a`) and mean one destination; storing the
 * written strings made the link checker request that target once per spelling and drift report a
 * material change when a CMS rotated a tracking parameter. Falls back to the trimmed string when the
 * URL cannot be parsed, so a `data:` image is still a value, just a distinct one.
 */
export function urlIdentity(input: string): string {
  try {
    return normalizeUrl(input);
  } catch {
    return input.trim();
  }
}

export function listingIdFor(url: string): string {
  const key = normalizeUrl(url);
  return `lst_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
}
