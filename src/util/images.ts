/**
 * Images the read tool can show a model: PNG, JPEG, GIF and WebP, the formats vision models take. Told apart by their
 * first bytes, never their names, with their size in pixels from the header (no image library needed).
 */

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface ImageInfo {
  mediaType: ImageMediaType;
  width: number;
  height: number;
}

const startsWith = (buf: Buffer, bytes: readonly number[], at = 0): boolean => bytes.every((b, i) => buf[at + i] === b);

/** A JPEG's size, from its first frame header (SOFn); APP segments such as EXIF come before it. */
function jpegSize(buf: Buffer): { width: number; height: number } | null {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1]!;
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    // Frame headers: C0-CF, except C4 (Huffman tables), C8 (reserved) and CC (arithmetic coding).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (marker === 0xd9 || marker === 0xda) return null; // the end, or the image data, before any frame header
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      i += 2; // markers without a length
      continue;
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

/** A WebP's size, from its first chunk: VP8 (lossy), VP8L (lossless) or VP8X (extended). */
function webpSize(buf: Buffer): { width: number; height: number } | null {
  const chunk = buf.toString("latin1", 12, 16);
  if (chunk === "VP8 " && buf.length >= 30 && startsWith(buf, [0x9d, 0x01, 0x2a], 23))
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X" && buf.length >= 30) return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  return null;
}

/** What image this is, and its size; null for anything else, a truncated image included. */
export function imageInfo(buf: Buffer): ImageInfo | null {
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (buf.length < 24 || buf.toString("latin1", 12, 16) !== "IHDR") return null;
    return { mediaType: "image/png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (startsWith(buf, [0xff, 0xd8, 0xff])) {
    const size = jpegSize(buf);
    return size ? { mediaType: "image/jpeg", ...size } : null;
  }
  if ((buf.toString("latin1", 0, 6) === "GIF87a" || buf.toString("latin1", 0, 6) === "GIF89a") && buf.length >= 10) {
    return { mediaType: "image/gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
    const size = webpSize(buf);
    return size ? { mediaType: "image/webp", ...size } : null;
  }
  return null;
}
