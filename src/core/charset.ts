/**
 * A page is decoded in the charset it declares.
 *
 * `Response.text()` is UTF-8, full stop. A directory or partner page that is served as
 * `text/html; charset=windows-1252`, or that only says `<meta charset="iso-8859-1">`, therefore
 * arrives as mojibake: every accented character becomes U+FFFD, and the corrupted text is what is
 * stored as `facts.title`, `facts.headings` and the listing's name — permanently, for that
 * observation, and as a false "material drift" against any observation taken from a correct decode.
 *
 * The order is the one the HTML standard uses: byte-order mark, then the `Content-Type` header,
 * then a `<meta>` declaration inside the first 1024 bytes, then UTF-8 (the encoding standard's
 * default for a document that says nothing). An undeclarable or unreadable label falls back to
 * UTF-8 rather than throwing: a page is never refused for its encoding, it is decoded as best the
 * runtime can.
 */

export type CharsetSource = 'bom' | 'header' | 'meta' | 'utf-8';

export interface DecodedPage {
  /** The decoded text. */
  text: string;
  /** The label actually used (`utf-8` when nothing declared one, or the declaration was unusable). */
  charset: string;
  /** Where the label came from, for the audit trail. */
  source: CharsetSource;
}

/** The HTML standard scans the first 1024 bytes for a `<meta>` charset declaration. */
export const META_SCAN_BYTES = 1024;

/**
 * The `charset` parameter of a `Content-Type` header, lowercased, or `null`.
 * `text/html; charset="Windows-1252"` → `windows-1252`.
 */
export function charsetFromContentType(header: string | null | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(';').slice(1)) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim().toLowerCase() !== 'charset') continue;
    const label = cleanLabel(part.slice(eq + 1));
    if (label) return label;
  }
  return null;
}

/**
 * The first charset declared by a `<meta>` element in the document's first 1024 bytes, or `null`.
 * Handles both forms the standard defines:
 *   `<meta charset="windows-1252">` and
 *   `<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">`.
 */
export function charsetFromMeta(bytes: Uint8Array): string | null {
  const limit = Math.min(bytes.length, META_SCAN_BYTES);
  let head = '';
  for (const byte of bytes.subarray(0, limit)) head += String.fromCharCode(byte);

  const meta = /<meta\s+[^>]*?charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/]+))/gi;
  for (const match of head.matchAll(meta)) {
    const label = cleanLabel(match[1] ?? match[2] ?? match[3] ?? '');
    if (label) return label;
  }
  return null;
}

/** The label of a byte-order mark, or `null`. A BOM outranks every declaration. */
export function bomCharset(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  // UTF-32LE also begins FF FE 00 00; it is not a charset TextDecoder supports, so leave it to UTF-16
  // only when the following two bytes are not both zero.
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  return null;
}

/**
 * WHATWG's windows-1252 index for the C1 bytes, which Node's ICU converter leaves as C1 controls.
 *
 * `new TextDecoder('windows-1252')` on this runtime decodes `0x93` to U+0093 and `0x92` to U+0092,
 * where the Encoding Standard maps them to `“` and `'`. Those are the most common non-ASCII bytes
 * in real English copy, so a page's title would keep an invisible control character where the page
 * meant a quoted word. `undefined` entries are the Standard's "no character" positions.
 */
const WINDOWS_1252_C1: Record<number, string | undefined> = {
  0x80: '\u20AC',
  0x82: '\u201A',
  0x83: '\u0192',
  0x84: '\u201E',
  0x85: '\u2026',
  0x86: '\u2020',
  0x87: '\u2021',
  0x88: '\u02C6',
  0x89: '\u2030',
  0x8a: '\u0160',
  0x8b: '\u2039',
  0x8c: '\u0152',
  0x8e: '\u017D',
  0x91: '\u2018',
  0x92: '\u2019',
  0x93: '\u201C',
  0x94: '\u201D',
  0x95: '\u2022',
  0x96: '\u2013',
  0x97: '\u2014',
  0x98: '\u02DC',
  0x99: '\u2122',
  0x9a: '\u0161',
  0x9b: '\u203A',
  0x9c: '\u0153',
  0x9e: '\u017E',
  0x9f: '\u0178',
};

/** Replace C1 characters in a windows-1252 decode with the punctuation the page wrote. */
export function fixWindows1252(text: string): string {
  return text.replace(/[\u0080-\u009F]/g, (c) => {
    const mapped = WINDOWS_1252_C1[c.charCodeAt(0)];
    return mapped ?? '\uFFFD';
  });
}

/**
 * Decode `bytes` in the charset the document declares, in BOM → header → `<meta>` → UTF-8 order.
 * Never throws: an unknown label is decoded as UTF-8 and reported as such.
 */
export function decodePage(bytes: Uint8Array, contentType?: string | null): DecodedPage {
  const fromBom = bomCharset(bytes);
  const fromHeader = fromBom ? null : charsetFromContentType(contentType);
  const fromMeta = fromBom || fromHeader ? null : charsetFromMeta(bytes);

  const declared = fromBom ?? fromHeader ?? fromMeta;
  const source: CharsetSource = fromBom ? 'bom' : fromHeader ? 'header' : fromMeta ? 'meta' : 'utf-8';
  // A declared label the runtime cannot decode is not the end of the page: UTF-8 is the fallback,
  // and the answer says so.
  const candidates: Array<{ label: string; source: CharsetSource }> = declared
    ? [{ label: declared, source }, { label: 'utf-8', source: 'utf-8' }]
    : [{ label: 'utf-8', source: 'utf-8' }];

  for (const candidate of candidates) {
    try {
      const decoder = new TextDecoder(candidate.label);
      const text = decoder.decode(bytes);
      return {
        text: decoder.encoding === 'windows-1252' ? fixWindows1252(text) : text,
        charset: decoder.encoding,
        source: candidate.source,
      };
    } catch {
      // An unknown label is not a reason to lose the page; try the next candidate.
    }
  }
  // `TextDecoder('utf-8')` cannot throw, so this is unreachable in practice.
  return { text: new TextDecoder('utf-8').decode(bytes), charset: 'utf-8', source: 'utf-8' };
}

function cleanLabel(raw: string): string | null {
  const label = raw.trim().replace(/^["']|["']$/g, '').trim().toLowerCase();
  return label === '' ? null : label;
}
