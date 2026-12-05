import { z } from "zod";

/**
 * `$secret` fields: write-only values (API keys, OAuth client secrets).
 *
 * Writing `{ "$secret": "<plaintext>" }` stores the value encrypted outside the document; the
 * document itself only ever holds the {@link SecretRef} form, so every read path (RPC, MCP,
 * live queries, the Inspector, templates) sees `{ "$secret": true, "hint": "…f3a9" }`.
 * Writing a {@link SecretRef} back (e.g. round-tripping a record) keeps the stored value.
 */

export const MAX_SECRET_BYTES = 16 * 1024;

/** Written form: the plaintext. */
export interface SecretWrite {
  $secret: string;
}

/** Stored and read form. */
export interface SecretRef {
  $secret: true;
  /** Last four characters of the value, for recognizing which secret is set. */
  hint: string;
  setAt: string;
}

export const SecretWriteSchema = z.object({ $secret: z.string().min(1) }).strict();
export const SecretRefSchema = z
  .object({ $secret: z.literal(true), hint: z.string().optional(), setAt: z.string().optional() })
  .strict();
/** A secret as it may appear in written document data. */
export const SecretValueSchema = z.union([SecretWriteSchema, SecretRefSchema]);

export function isSecretMarker(value: unknown): value is { $secret: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value) && "$secret" in value;
}

export function isSecretWrite(value: unknown): value is SecretWrite {
  return isSecretMarker(value) && typeof value.$secret === "string";
}

export function isSecretRef(value: unknown): value is SecretRef {
  return isSecretMarker(value) && value.$secret === true;
}

/** Secrets shorter than this get no hint: four characters would give too much of them away. */
const MIN_HINTED_SECRET_LENGTH = 12;

/** The hint shown for a secret: its last four characters (none for short secrets). */
export function secretHint(plaintext: string): string {
  return plaintext.length >= MIN_HINTED_SECRET_LENGTH ? `…${plaintext.slice(-4)}` : "…";
}
