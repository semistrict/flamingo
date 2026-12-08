import { createDecipheriv } from "node:crypto";
import { FlamingoError } from "@flamingo/protocol";

/**
 * Read-only decoder for legacy AES-256-GCM BLOB envelopes written before DatabaseDO switched to
 * plain-text SQLite storage:
 *
 *     version (1 byte) | key id length (1 byte) | key id (UTF-8) | nonce (12) | ciphertext | tag (16)
 */

export const ENVELOPE_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder("utf-8", { fatal: true });

function aad(head: Uint8Array, location: string): Uint8Array {
  const loc = utf8.encode(location);
  const out = new Uint8Array(head.byteLength + loc.byteLength);
  out.set(head);
  out.set(loc, head.byteLength);
  return out;
}

function unreadable(location: string): FlamingoError {
  return new FlamingoError(
    "INTERNAL_ERROR",
    `A stored value (${location.split("\u0000").slice(0, 2).join(".")}) failed to decrypt: it was altered, moved, or sealed with another key.`,
    { retryable: false },
  );
}

/** The id of the data key an envelope was sealed with. */
export function envelopeKeyId(envelope: Uint8Array, location: string): string {
  if (envelope.byteLength < 2 || envelope[0] !== ENVELOPE_VERSION) throw unreadable(location);
  const idLength = envelope[1]!;
  if (envelope.byteLength < 2 + idLength + NONCE_BYTES + TAG_BYTES) throw unreadable(location);
  try {
    return fromUtf8.decode(envelope.subarray(2, 2 + idLength));
  } catch {
    throw unreadable(location);
  }
}

/** Open a legacy envelope sealed at `location` with `key` (the subkey of {@link envelopeKeyId}). */
export function openValue(key: Uint8Array, location: string, envelope: Uint8Array): Uint8Array {
  envelopeKeyId(envelope, location);
  const headLength = 2 + envelope[1]!;
  const nonce = envelope.subarray(headLength, headLength + NONCE_BYTES);
  const body = envelope.subarray(headLength + NONCE_BYTES, envelope.byteLength - TAG_BYTES);
  const tag = envelope.subarray(envelope.byteLength - TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(envelope.subarray(0, headLength), location));
    decipher.setAuthTag(tag);
    const first = decipher.update(body);
    const final = decipher.final();
    const out = new Uint8Array(first.byteLength + final.byteLength);
    out.set(first);
    out.set(final, first.byteLength);
    return out;
  } catch {
    throw unreadable(location);
  }
}
