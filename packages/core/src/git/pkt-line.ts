import { GitProtocolError } from "./errors.ts";

/**
 * Git Smart HTTP `pkt-line` framing and sideband helpers (RFC/Git pack-protocol v1).
 */

export const ZERO_OID = "0000000000000000000000000000000000000000";
export const FLUSH_PKT = new Uint8Array([0x30, 0x30, 0x30, 0x30]); // "0000"
export const DELIM_PKT = new Uint8Array([0x30, 0x30, 0x30, 0x31]); // "0001"
export const MAX_PKT_DATA = 65516;
export const MAX_SIDEBAND_PAYLOAD = 65515;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Encode a single Git pkt-line (`4-hex-digit total length` + payload). */
export function encodePktLine(data: string | Uint8Array): Uint8Array {
  const payload = typeof data === "string" ? encoder.encode(data) : data;
  const totalLen = payload.byteLength + 4;
  if (totalLen > 65520) {
    throw new RangeError(`Git pkt-line length ${totalLen} exceeds maximum 65520 bytes.`);
  }
  const header = totalLen.toString(16).padStart(4, "0");
  const out = new Uint8Array(totalLen);
  out[0] = header.charCodeAt(0);
  out[1] = header.charCodeAt(1);
  out[2] = header.charCodeAt(2);
  out[3] = header.charCodeAt(3);
  out.set(payload, 4);
  return out;
}

/** Encode a payload into one or more sideband pkt-lines (`channel`: 1 = pack/data, 2 = progress, 3 = error). */
export function encodeSideband(channel: 1 | 2 | 3, payload: Uint8Array, maxChunk = MAX_SIDEBAND_PAYLOAD): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < payload.byteLength; offset += maxChunk) {
    const slice = payload.subarray(offset, Math.min(offset + maxChunk, payload.byteLength));
    const frame = new Uint8Array(1 + slice.byteLength);
    frame[0] = channel;
    frame.set(slice, 1);
    chunks.push(encodePktLine(frame));
  }
  return concatBytes(chunks);
}

export type DecodedPktLine =
  | { kind: "flush" }
  | { kind: "delim" }
  | { kind: "data"; bytes: Uint8Array; text: string };

/**
 * Decode Git pkt-lines from `bytes`.
 * If `stopAtFirstFlush` is true (used for `git-receive-pack` where a binary `PACK` immediately
 * follows the command section's flush packet), stops after the first `0000` and returns the
 * unconsumed trailing bytes in `remainder`.
 */
export function decodePktLines(
  bytes: Uint8Array,
  options: { stopAtFirstFlush?: boolean } = {},
): { lines: DecodedPktLine[]; remainder: Uint8Array } {
  const lines: DecodedPktLine[] = [];
  let offset = 0;

  while (offset + 4 <= bytes.byteLength) {
    const hex = decoder.decode(bytes.subarray(offset, offset + 4));
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
      throw new GitProtocolError(`Invalid Git pkt-line length prefix '${hex}' at byte ${offset}.`);
    }
    const len = parseInt(hex, 16);
    if (len === 0) {
      lines.push({ kind: "flush" });
      offset += 4;
      if (options.stopAtFirstFlush) {
        return { lines, remainder: bytes.subarray(offset) };
      }
      continue;
    }
    if (len === 1) {
      lines.push({ kind: "delim" });
      offset += 4;
      continue;
    }
    if (len < 4 || offset + len > bytes.byteLength) {
      throw new GitProtocolError(`Truncated or malformed Git pkt-line (length ${len} at byte ${offset}).`);
    }
    const dataBytes = bytes.subarray(offset + 4, offset + len);
    lines.push({ kind: "data", bytes: dataBytes, text: decoder.decode(dataBytes) });
    offset += len;
  }

  return { lines, remainder: bytes.subarray(offset) };
}
