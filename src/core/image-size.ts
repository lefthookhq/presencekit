/**
 * Image dimensions, read from the bytes themselves.
 *
 * `allowed.asset-spec` is the one check that talks about a *logo*, and every profile that has one
 * declares a minimum (`logoMinPx`: 512 for a directory card, 1024 for an app-store icon). Counting
 * `<img>` tags cannot hold that promise: a 1×1 tracking pixel, a 32×32 favicon and a logo that
 * answers 404 all read the same as a real 1024px icon. So the size is read from the header of the
 * file that answered, for the formats a listing page actually ships.
 *
 * Pure: bytes in, dimensions out. No I/O, no network, no dependencies.
 */

export interface ImageDimensions {
  width: number;
  height: number;
  format: 'png' | 'jpeg' | 'gif' | 'webp' | 'svg';
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  for (let i = start; i < start + length; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) return out;
    out += String.fromCharCode(byte);
  }
  return out;
}

function u16be(bytes: Uint8Array, offset: number): number | null {
  if (offset + 2 > bytes.length) return null;
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function u16le(bytes: Uint8Array, offset: number): number | null {
  if (offset + 2 > bytes.length) return null;
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function u32be(bytes: Uint8Array, offset: number): number | null {
  if (offset + 4 > bytes.length) return null;
  return (
    (((bytes[offset] ?? 0) << 24) >>> 0) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

function u24le(bytes: Uint8Array, offset: number): number | null {
  if (offset + 3 > bytes.length) return null;
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngSize(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24) return null;
  if (!PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return null;
  if (ascii(bytes, 12, 4) !== 'IHDR') return null;
  const width = u32be(bytes, 16);
  const height = u32be(bytes, 20);
  if (!width || !height) return null;
  return { width, height, format: 'png' };
}

function gifSize(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null;
  const signature = ascii(bytes, 0, 6);
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return null;
  const width = u16le(bytes, 6);
  const height = u16le(bytes, 8);
  if (!width || !height) return null;
  return { width, height, format: 'gif' };
}

/** SOF markers carry the frame size; C4 (DHT), C8 (JPG) and CC (DAC) share the range but do not. */
function isStartOfFrame(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

function jpegSize(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1] ?? 0;
    // Padding and standalone markers carry no length field.
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    const length = u16be(bytes, offset + 2);
    if (length === null || length < 2) return null;
    if (isStartOfFrame(marker)) {
      const height = u16be(bytes, offset + 5);
      const width = u16be(bytes, offset + 7);
      if (!width || !height) return null;
      return { width, height, format: 'jpeg' };
    }
    offset += 2 + length;
  }
  return null;
}

function webpSize(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 30) return null;
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return null;
  const chunk = ascii(bytes, 12, 4);
  if (chunk === 'VP8X') {
    const width = u24le(bytes, 24);
    const height = u24le(bytes, 27);
    if (width === null || height === null) return null;
    return { width: width + 1, height: height + 1, format: 'webp' };
  }
  if (chunk === 'VP8 ') {
    // Lossy: the frame header starts after the 3-byte start code 9D 01 2A.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = u16le(bytes, 26);
    const height = u16le(bytes, 28);
    if (!width || !height) return null;
    return { width: width & 0x3fff, height: height & 0x3fff, format: 'webp' };
  }
  if (chunk === 'VP8L') {
    // Lossless: signature 0x2F, then 14 bits of width-1 and 14 bits of height-1.
    if (bytes[20] !== 0x2f) return null;
    const b0 = bytes[21] ?? 0;
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return { width, height, format: 'webp' };
  }
  return null;
}

function svgSize(bytes: Uint8Array): ImageDimensions | null {
  // An SVG root element is text; the first 4 KiB is enough to reach it.
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 4096));
  const tag = /<svg\b([^>]*)>/i.exec(head)?.[1] ?? null;
  if (tag === null) return null;
  const length = (value: string | undefined): number | null => {
    if (!value) return null;
    const match = /^\s*([0-9]*\.?[0-9]+)\s*(px)?\s*$/i.exec(value);
    if (!match) return null;
    const number = Number(match[1]);
    return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
  };
  const attr = (name: string): string | undefined =>
    new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag)?.[1];
  const width = length(attr('width'));
  const height = length(attr('height'));
  if (width && height) return { width, height, format: 'svg' };
  const viewBox = attr('viewBox') ?? attr('viewbox');
  if (viewBox) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number);
    const w = parts[2];
    const h = parts[3];
    if (parts.length === 4 && w && h && w > 0 && h > 0) {
      return { width: Math.round(w), height: Math.round(h), format: 'svg' };
    }
  }
  return null;
}

/**
 * Read the pixel dimensions of an image from its bytes, or `null` when this build does not know the
 * format. `null` is not "broken": the caller reports an unmeasured asset as `ok: null` with the
 * format it saw, never as a pass and never as a failure.
 */
export function imageSize(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 8) return null;
  return pngSize(bytes) ?? gifSize(bytes) ?? jpegSize(bytes) ?? webpSize(bytes) ?? svgSize(bytes);
}
