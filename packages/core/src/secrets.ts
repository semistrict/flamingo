import {
  FlamingoError,
  isSecretMarker,
  isSecretRef,
  isSecretWrite,
  MAX_SECRET_BYTES,
  secretHint,
  type SecretRef,
} from "@flamingo/protocol";
import { fromBase64Url, toBase64Url, utf8Bytes } from "./encoding.ts";

/**
 * `$secret` fields. Documents hold only {@link SecretRef} markers; plaintexts are encrypted
 * (AES-256-GCM, one HKDF-derived key per database, AAD bound to the record and field) and kept
 * outside the document by the storage layer.
 */

export interface SecretWritePlan {
  /** The document data to store: every `$secret` is a {@link SecretRef}. */
  data: Record<string, unknown>;
  /** Plaintexts to encrypt and store, by field path (`a.b[0].c`). */
  writes: Array<{ fieldPath: string; plaintext: string }>;
  /** Field paths of every secret in `data`. Stored secrets at other paths are deleted. */
  fieldPaths: string[];
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Collect the {@link SecretRef}s of a document by field path. */
export function collectSecretRefs(data: unknown): Map<string, SecretRef> {
  const out = new Map<string, SecretRef>();
  const walk = (node: unknown, fieldPath: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${fieldPath}[${idx}]`));
      return;
    }
    if (!isPlainObj(node)) return;
    if (isSecretRef(node)) {
      out.set(fieldPath, node);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      walk(v, fieldPath ? `${fieldPath}.${k}` : k);
    }
  };
  walk(data, "");
  return out;
}

/**
 * Replace written secrets with markers. `{ "$secret": "<plaintext>" }` becomes a new secret;
 * a {@link SecretRef} keeps the secret already stored at that field of `existing` (it may not
 * point anywhere else); any other `$secret` value is rejected.
 */
export function planSecretWrites(
  data: Record<string, unknown>,
  existing: Record<string, unknown> | null,
  nowIso: string,
): SecretWritePlan {
  const stored = collectSecretRefs(existing);
  const writes: SecretWritePlan["writes"] = [];
  const fieldPaths: string[] = [];

  const walk = (node: unknown, fieldPath: string, ambiguousKey: string | null): unknown => {
    if (Array.isArray(node)) return node.map((item, idx) => walk(item, `${fieldPath}[${idx}]`, ambiguousKey));
    if (!isPlainObj(node)) return node;
    if (isSecretMarker(node)) {
      if (!fieldPath) {
        throw new FlamingoError("INVALID_QUERY", "A document cannot itself be a $secret.");
      }
      if (ambiguousKey !== null) {
        // Field paths join keys with '.' and '[i]': such keys would make two fields share a secret.
        throw new FlamingoError(
          "INVALID_QUERY",
          `$secret at '${fieldPath}' is under key '${ambiguousKey}'; keys on the path to a secret must be non-empty and cannot contain '.', '[' or ']'.`,
          { details: { fieldPath } },
        );
      }
      if (isSecretWrite(node) && Object.keys(node).length === 1) {
        const bytes = utf8Bytes(node.$secret).byteLength;
        if (bytes === 0 || bytes > MAX_SECRET_BYTES) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `$secret at '${fieldPath}' must be 1..${MAX_SECRET_BYTES} bytes.`,
            { details: { fieldPath } },
          );
        }
        writes.push({ fieldPath, plaintext: node.$secret });
        fieldPaths.push(fieldPath);
        return { $secret: true, hint: secretHint(node.$secret), setAt: nowIso } satisfies SecretRef;
      }
      if (isSecretRef(node)) {
        const kept = stored.get(fieldPath);
        if (!kept) {
          throw new FlamingoError(
            "INVALID_QUERY",
            `No secret is stored at '${fieldPath}'. Write { "$secret": "<value>" } to set one.`,
            { details: { fieldPath } },
          );
        }
        fieldPaths.push(fieldPath);
        return kept;
      }
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid $secret at '${fieldPath}': write { "$secret": "<value>" } (a string).`,
        { details: { fieldPath } },
      );
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = walk(v, fieldPath ? `${fieldPath}.${k}` : k, ambiguousKey ?? (k === "" || /[.[\]]/.test(k) ? k : null));
    }
    return out;
  };

  return { data: walk(data, "", null) as Record<string, unknown>, writes, fieldPaths };
}

/** Replace every secret with `null` (for copies, such as templates, that cannot carry them). */
export function stripSecrets(data: Record<string, unknown>): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isPlainObj(node)) return node;
    if (isSecretMarker(node)) return null;
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
  };
  return walk(data) as Record<string, unknown>;
}

/** The per-database key for `$secret` values, derived from the deployment's master secret. */
export async function deriveSecretsKey(
  masterSecret: string,
  tenantId: string,
  databaseId: string,
): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey("raw", utf8Bytes(masterSecret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: utf8Bytes("flamingo-secrets-v1"),
      info: utf8Bytes(`${tenantId}/${databaseId}`),
    },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export interface EncryptedSecret {
  iv: string;
  ct: string;
}

/** Encrypt a secret, binding it to `aad` (e.g. `recordPath#fieldPath`) so it cannot be moved. */
export async function encryptSecret(key: CryptoKey, aad: string, plaintext: string): Promise<EncryptedSecret> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8Bytes(aad) },
    key,
    utf8Bytes(plaintext),
  );
  return { iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ct)) };
}

export async function decryptSecret(key: CryptoKey, aad: string, sealed: EncryptedSecret): Promise<string> {
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(sealed.iv), additionalData: utf8Bytes(aad) },
    key,
    fromBase64Url(sealed.ct),
  );
  return new TextDecoder().decode(pt);
}

/** AAD of a document field's secret. */
export function secretFieldAad(recordPath: string, fieldPath: string): string {
  return `${recordPath}#${fieldPath}`;
}

const UNSAFE_SEGMENTS = new Set(["__proto__", "prototype", "constructor"]);

/** The segments of a field path (`a.b[0].c`); rejects segments that would reach object prototypes. */
function fieldPathSegments(fieldPath: string): string[] {
  const parts = fieldPath.match(/[^.[\]]+/g) ?? [];
  if (parts.length === 0 || parts.some((p) => UNSAFE_SEGMENTS.has(p))) {
    throw new FlamingoError("INVALID_QUERY", `Invalid field path '${fieldPath}'.`);
  }
  return parts;
}

/** Read the value at a field path (`a.b[0].c`) of a document (own properties only). */
export function getAtFieldPath(data: unknown, fieldPath: string): unknown {
  let node: unknown = data;
  for (const part of fieldPathSegments(fieldPath)) {
    if (node === null || typeof node !== "object" || !Object.hasOwn(node, part)) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

/** Set the value at a field path (`a.b[0].c`) of a document, creating objects along the way. */
export function setAtFieldPath(data: Record<string, unknown>, fieldPath: string, value: unknown): void {
  const parts = fieldPathSegments(fieldPath);
  let node: Record<string, unknown> = data;
  for (const part of parts.slice(0, -1)) {
    const next = Object.hasOwn(node, part) ? node[part] : undefined;
    if (next === null || typeof next !== "object") node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts.at(-1)!] = value;
}
