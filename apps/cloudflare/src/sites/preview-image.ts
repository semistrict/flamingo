import { fromBase64 } from "@flamingo/core";
import { FlamingoError, MAX_SITE_PREVIEW_BYTES } from "@flamingo/protocol";

/** What a client may submit as a site's preview image: a PNG that browsers can show at little cost. */

const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;
/** A small file can hold a huge image: every viewer of the Console's home page has to decode it. */
const MAX_PIXELS = 20_000_000;

/** The signature, then the length and the type of the `IHDR` chunk every PNG starts with. */
const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];

const HOW_TO_TAKE_ONE =
  "Take one with `npx @semistrict/flamingo dev preview --out preview.png` (1280 pixels wide; add `--full-page false` for the first screen only, which makes a smaller file).";

export interface PreviewImage {
  bytes: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
}

/** The PNG in `contentBase64`, or `INVALID_QUERY` / `ASSET_TOO_LARGE` saying what is wrong with it. */
export function decodePreviewImage(contentBase64: string): PreviewImage {
  const bytes = decodeBase64(contentBase64);
  if (bytes.byteLength > MAX_SITE_PREVIEW_BYTES) {
    throw new FlamingoError(
      "ASSET_TOO_LARGE",
      `A site preview is limited to ${MAX_SITE_PREVIEW_BYTES} bytes (2 MiB); this one has ${bytes.byteLength}.`,
      { details: { sizeBytes: bytes.byteLength, maxBytes: MAX_SITE_PREVIEW_BYTES }, hint: HOW_TO_TAKE_ONE },
    );
  }
  if (bytes.byteLength < PNG_START.length + 8 || PNG_START.some((byte, index) => bytes[index] !== byte)) {
    throw new FlamingoError("INVALID_QUERY", "A site preview must be a PNG image.", { hint: HOW_TO_TAKE_ONE });
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset);
  const width = header.getUint32(PNG_START.length);
  const height = header.getUint32(PNG_START.length + 4);
  if (width < MIN_WIDTH || height < MIN_HEIGHT || width * height > MAX_PIXELS) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `A site preview must be at least ${MIN_WIDTH}x${MIN_HEIGHT} and have at most ${MAX_PIXELS / 1_000_000} million pixels; this one is ${width}x${height}.`,
      { details: { width, height }, hint: HOW_TO_TAKE_ONE },
    );
  }
  return { bytes, width, height };
}

function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  try {
    return fromBase64(text);
  } catch (cause) {
    throw new FlamingoError("INVALID_QUERY", "'contentBase64' is not valid base64.", {
      hint: "Pass the PNG file's bytes in standard base64, without a 'data:' prefix.",
      cause,
    });
  }
}
