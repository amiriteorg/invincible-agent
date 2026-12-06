/**
 * Images the read tool can show the model: told apart by their first bytes, with their size in pixels.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { imageInfo } from "../src/util/images.ts";
import { png } from "./helpers/images.ts";
import { ROOT } from "./helpers/run.ts";

/** Small images real encoders wrote (ImageMagick 7), one of each kind the parser tells apart. */
export const IMAGE_FIXTURES = join(ROOT, "test", "fixtures", "images");

describe("images", () => {
  it("knows a PNG and its size", () => {
    assert.deepEqual(imageInfo(png(640, 480)), { mediaType: "image/png", width: 640, height: 480 });
  });

  it("knows a JPEG and its size, past an APP segment, from its frame header", () => {
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x10]), Buffer.alloc(14, 0x41)]);
    const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof0, Buffer.from([0xff, 0xd9])]);
    assert.deepEqual(imageInfo(jpeg), { mediaType: "image/jpeg", width: 800, height: 600 });
  });

  it("knows a GIF and a WebP (lossy, lossless and extended) and their sizes", () => {
    const gif = Buffer.concat([Buffer.from("GIF89a", "latin1"), Buffer.from([0x40, 0x01, 0xf0, 0x00]), Buffer.alloc(8)]);
    assert.deepEqual(imageInfo(gif), { mediaType: "image/gif", width: 320, height: 240 });
    const riff = (fourcc: string, body: Buffer): Buffer => Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("WEBP", "latin1"), Buffer.from(fourcc, "latin1"), Buffer.alloc(4), body]);
    // VP8: a frame tag, the start code, then 14-bit width and height.
    const lossy = riff("VP8 ", Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, 0x80, 0x02, 0xe0, 0x01]));
    assert.deepEqual(imageInfo(lossy), { mediaType: "image/webp", width: 640, height: 480 });
    // VP8L: the signature byte, then width-1 and height-1 in 14 bits each.
    const w = 99, h = 49;
    const bits = (w - 1) | ((h - 1) << 14);
    const lossless = riff("VP8L", Buffer.from([0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >> 24) & 0xff]));
    assert.deepEqual(imageInfo(lossless), { mediaType: "image/webp", width: 99, height: 49 });
    // VP8X: flags, then width-1 and height-1 in 24 bits each.
    const extended = riff("VP8X", Buffer.from([0, 0, 0, 0, 0xff, 0x03, 0x00, 0xb3, 0x02, 0x00]));
    assert.deepEqual(imageInfo(extended), { mediaType: "image/webp", width: 1024, height: 692 });
  });

  it("reads the small images real encoders wrote: every kind of JPEG and WebP it handles", () => {
    const expected: Record<string, [string, number, number]> = {
      "tiny.png": ["image/png", 16, 12],
      "baseline.jpg": ["image/jpeg", 20, 10],
      "progressive.jpg": ["image/jpeg", 20, 10], // SOF2
      "exif.jpg": ["image/jpeg", 20, 10], // its frame header after a 3 KB EXIF segment, as a camera's
      "tiny.gif": ["image/gif", 12, 8],
      "lossy.webp": ["image/webp", 24, 16], // VP8
      "lossless.webp": ["image/webp", 24, 16], // VP8L
      "alpha.webp": ["image/webp", 24, 16], // VP8X
    };
    assert.deepEqual(readdirSync(IMAGE_FIXTURES).sort(), Object.keys(expected).sort(), "every fixture has its case, and every case its file");
    for (const [file, [mediaType, width, height]] of Object.entries(expected)) {
      assert.deepEqual(imageInfo(readFileSync(join(IMAGE_FIXTURES, file))), { mediaType, width, height }, file);
    }
  });

  it("says no to anything else, a truncated image included", () => {
    assert.equal(imageInfo(Buffer.from("P3\n2 2\n255\n", "latin1")), null, "PPM isn't one models take");
    assert.equal(imageInfo(Buffer.from("hello")), null);
    assert.equal(imageInfo(png(4, 4).subarray(0, 20)), null);
    assert.equal(imageInfo(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])), null);
  });
});
