import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { FlamingoError } from "@flamingo/protocol";

/**
 * Synchronous AES-256-GCM for values stored inside a DatabaseDO. Records are read and written
 * inside synchronous storage transactions (an atomic patch reads the current document there), so
 * this uses `node:crypto` rather than Web Crypto's promises.
 *
 * A sealed value is a self-describing envelope, stored as a BLOB (plaintext stays TEXT, so both
 * forms coexist in one column and every read dispatches on the stored type):
 *
 *     version (1 byte) | key id length (1 byte) | key id (UTF-8) | nonce (12) | ciphertext | tag (16)
 *
 * The additional authenticated data is the header (version and key id) followed by the value's
 * location (table, column and row): a ciphertext moved to another row or column, or relabelled
 * with another key id, fails to open.
 *
 * Nonces: 96 random bits per value. Random nonces keep the chance of any repeat under 2^-32 for
 * up to 2^32 values sealed under one key (NIST SP 800-38D, 8.3). Each data key's `records` subkey
 * must stay well below that: a database sealing 1,000 values every second, without pause, would
 * reach it after about 136 years. A new data key (every value records its key id) resets the count.
 */

export const ENVELOPE_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_KEY_ID_BYTES = 255;

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder("utf-8", { fatal: true });

function header(keyId: string): Uint8Array {
  const id = utf8.encode(keyId);
  if (id.byteLength > MAX_KEY_ID_BYTES) {
    throw new FlamingoError("INTERNAL_ERROR", `Data key id '${keyId}' is too long for a sealed value.`, { retryable: false });
  }
  const out = new Uint8Array(2 + id.byteLength);
  out[0] = ENVELOPE_VERSION;
  out[1] = id.byteLength;
  out.set(id, 2);
  return out;
}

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

/** Seal `plaintext` with `key` (a 32-byte `records` subkey), bound to its `location`. */
export function sealValue(key: Uint8Array, keyId: string, location: string, plaintext: Uint8Array): Uint8Array<ArrayBuffer> {
  const head = header(keyId);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(head, location));
  const body = cipher.update(plaintext);
  const final = cipher.final();
  const tag = cipher.getAuthTag();
  const out = new Uint8Array(head.byteLength + NONCE_BYTES + body.byteLength + final.byteLength + TAG_BYTES);
  let at = 0;
  for (const part of [head, nonce, body, final, tag]) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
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

/** Open an envelope sealed at `location` with `key` (the subkey of {@link envelopeKeyId}). */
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

/** HMAC-SHA-256 of `input` under `key`, base64url (a keyed hash: equal inputs give equal outputs). */
export function keyedHash(key: Uint8Array, input: string): string {
  return createHmac("sha256", key).update(input, "utf8").digest("base64url");
}
