import {
  createId,
  FlamingoError,
  type IdentityValue,
  type PrincipalType,
} from "@flamingo/protocol";
import { fromBase64Url, toBase64Url, utf8Bytes } from "./encoding.ts";

export interface Ed25519KeypairJwk {
  publicKeyJwk: JsonWebKey;
  privateKeyJwk: JsonWebKey;
}

export interface SealedIdentityPayload {
  id: string;
  orgId: string;
  databaseId: string;
  recordPath: string;
  fieldPath: string;
  sessionId: string | null;
  agentId: string | null;
  actorId: string | null;
  actorType: PrincipalType;
  participants: string[];
  simulatedBy?: string;
  issuedAt: string;
  nonce: string;
}

/** Parse a sealed payload; ones sealed before the org rename name their org `tenantId`. */
function readSealedPayload(json: string): SealedIdentityPayload {
  const { tenantId, ...payload } = JSON.parse(json) as SealedIdentityPayload & { tenantId?: string };
  return { ...payload, orgId: payload.orgId ?? tenantId };
}

function buildAadString(
  orgId: string,
  databaseId: string,
  recordPath: string,
  fieldPath: string,
): string {
  return `${orgId}|${databaseId}|${recordPath}|${fieldPath}`;
}

/** Generate an Ed25519 signing keypair exported as JWK (Web Crypto — Workers & Node compatible). */
export async function generateEd25519Keypair(): Promise<Ed25519KeypairJwk> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const [publicKeyJwk, privateKeyJwk] = await Promise.all([
    crypto.subtle.exportKey("jwk", pair.publicKey),
    crypto.subtle.exportKey("jwk", pair.privateKey),
  ]);
  return { publicKeyJwk, privateKeyJwk };
}

/** Generate an AES-256-GCM secret sealing key exported as JWK (per-DatabaseDO secret). */
export async function generateAes256SealKey(): Promise<JsonWebKey> {
  const key = (await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ])) as CryptoKey;
  return crypto.subtle.exportKey("jwk", key);
}

/**
 * Cryptographically seal (AES-256-GCM with path+field AAD) and sign (Ed25519) an identity attestation.
 */
export async function mintSealedIdentity(input: {
  orgId: string;
  databaseId: string;
  recordPath: string;
  fieldPath: string;
  sessionId: string | null;
  agentId: string | null;
  actorId: string | null;
  actorType: PrincipalType;
  participants: string[];
  simulatedBy?: string;
  keyId: string;
  signingPrivateKeyJwk: JsonWebKey;
  sealKeyJwk: JsonWebKey;
  issuedAt?: string;
}): Promise<IdentityValue> {
  const id = createId("identity");
  const issuedAt = input.issuedAt ?? new Date().toISOString();
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);

  const payload: SealedIdentityPayload = {
    id,
    orgId: input.orgId,
    databaseId: input.databaseId,
    recordPath: input.recordPath,
    fieldPath: input.fieldPath,
    sessionId: input.sessionId,
    agentId: input.agentId,
    actorId: input.actorId,
    actorType: input.actorType,
    participants: [...input.participants],
    ...(input.simulatedBy ? { simulatedBy: input.simulatedBy } : {}),
    issuedAt,
    nonce: toBase64Url(nonceBytes),
  };

  const aadStr = buildAadString(input.orgId, input.databaseId, input.recordPath, input.fieldPath);
  const aad = utf8Bytes(aadStr);
  const ivBuf = new ArrayBuffer(12);
  const iv = new Uint8Array(ivBuf);
  crypto.getRandomValues(iv);

  const [sealKey, signingKey] = await Promise.all([
    crypto.subtle.importKey("jwk", input.sealKeyJwk, { name: "AES-GCM" }, false, ["encrypt"]),
    crypto.subtle.importKey("jwk", input.signingPrivateKeyJwk, { name: "Ed25519" }, false, ["sign"]),
  ]);

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      sealKey,
      utf8Bytes(JSON.stringify(payload)),
    ),
  );
  const sealed = `v1.${toBase64Url(iv)}.${toBase64Url(ciphertext)}`;

  const sigBytes = new Uint8Array(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      signingKey,
      utf8Bytes(`${id}|${sealed}|${aadStr}`),
    ),
  );

  return {
    $identity: id,
    sealed,
    sig: toBase64Url(sigBytes),
    keyId: input.keyId,
    verified: true,
    sessionId: input.sessionId,
    agentId: input.agentId,
    actorId: input.actorId,
    actorType: input.actorType,
    participants: [...input.participants],
    ...(input.simulatedBy ? { simulatedBy: input.simulatedBy } : {}),
    issuedAt,
  };
}

/**
 * Cryptographically verify BOTH the Ed25519 signature AND the AES-256-GCM authenticated ciphertext
 * bound to `(orgId, databaseId, recordPath, fieldPath)`.
 */
export async function verifySealedIdentity(input: {
  identity: IdentityValue;
  orgId: string;
  databaseId: string;
  recordPath: string;
  fieldPath: string;
  sealKeyJwk: JsonWebKey;
  resolvePublicKey: (keyId: string) => Promise<JsonWebKey | null> | JsonWebKey | null;
}): Promise<{ valid: true; payload: SealedIdentityPayload } | { valid: false; reason: string }> {
  const { identity } = input;
  if (
    !identity ||
    typeof identity.$identity !== "string" ||
    typeof identity.sealed !== "string" ||
    typeof identity.sig !== "string" ||
    typeof identity.keyId !== "string"
  ) {
    return { valid: false, reason: "Malformed identity object." };
  }

  const parts = identity.sealed.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    return { valid: false, reason: "Unsupported sealed identity format." };
  }

  const pubJwk = await input.resolvePublicKey(identity.keyId);
  if (!pubJwk) {
    return { valid: false, reason: `Unknown signing keyId '${identity.keyId}'.` };
  }

  const aadStr = buildAadString(input.orgId, input.databaseId, input.recordPath, input.fieldPath);
  const aad = utf8Bytes(aadStr);

  try {
    const [verifyKey, sealKey] = await Promise.all([
      crypto.subtle.importKey("jwk", pubJwk, { name: "Ed25519" }, false, ["verify"]),
      crypto.subtle.importKey("jwk", input.sealKeyJwk, { name: "AES-GCM" }, false, ["decrypt"]),
    ]);

    const sigOk = await crypto.subtle.verify(
      { name: "Ed25519" },
      verifyKey,
      fromBase64Url(identity.sig),
      utf8Bytes(`${identity.$identity}|${identity.sealed}|${aadStr}`),
    );
    if (!sigOk) {
      return { valid: false, reason: "Ed25519 signature verification failed." };
    }

    const iv = fromBase64Url(parts[1]!);
    const ct = fromBase64Url(parts[2]!);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      sealKey,
      ct,
    );
    const payload = readSealedPayload(new TextDecoder().decode(plaintext));

    // Ensure outer readable metadata matches the cryptographically sealed plaintext exactly
    if (
      payload.id !== identity.$identity ||
      payload.orgId !== input.orgId ||
      payload.databaseId !== input.databaseId ||
      payload.recordPath !== input.recordPath ||
      payload.fieldPath !== input.fieldPath ||
      payload.sessionId !== identity.sessionId ||
      payload.agentId !== identity.agentId ||
      payload.actorId !== identity.actorId ||
      payload.actorType !== identity.actorType ||
      (payload.simulatedBy ?? undefined) !== (identity.simulatedBy ?? undefined) ||
      payload.issuedAt !== identity.issuedAt
    ) {
      return { valid: false, reason: "Outer identity fields do not match sealed payload." };
    }

    return { valid: true, payload };
  } catch {
    return { valid: false, reason: "AES-256-GCM decryption or AAD binding verification failed." };
  }
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isIdentityWriteSentinel(v: unknown): v is { $identity: true } {
  return isPlainObj(v) && v.$identity === true && Object.keys(v).length === 1;
}

export function isIdentityMarkerObject(v: unknown): v is Record<string, unknown> {
  return isPlainObj(v) && "$identity" in v;
}

/**
 * Recursively walk a document payload on write:
 * - `{ "$identity": true }` -> calls `mintForField(fieldPath)` to produce a sealed+signed IdentityValue.
 * - Any other `{ "$identity": ... }` object -> verifies it cryptographically against `(recordPath, fieldPath)`;
 *   rejects any forged, tampered, or transplanted value with `IDENTITY_FORGERY`.
 */
export async function processIdentityFieldsForWrite(
  data: Record<string, unknown>,
  handlers: {
    mintForField: (fieldPath: string) => Promise<IdentityValue>;
    verifyExisting: (
      candidate: IdentityValue,
      fieldPath: string,
    ) => Promise<{ valid: boolean; reason?: string }>;
  },
): Promise<Record<string, unknown>> {
  const walk = async (node: unknown, fieldPath: string): Promise<unknown> => {
    if (Array.isArray(node)) {
      return Promise.all(
        node.map((item, idx) => walk(item, fieldPath ? `${fieldPath}[${idx}]` : `[${idx}]`)),
      );
    }
    if (!isPlainObj(node)) return node;

    if (isIdentityWriteSentinel(node)) {
      return handlers.mintForField(fieldPath);
    }

    if (isIdentityMarkerObject(node)) {
      const check = await handlers.verifyExisting(node as unknown as IdentityValue, fieldPath);
      if (!check.valid) {
        throw new FlamingoError(
          "IDENTITY_FORGERY",
          `Invalid or forged $identity value at '${fieldPath}': ${check.reason ?? "verification failed"}`,
          { details: { fieldPath, reason: check.reason } },
        );
      }
      return node;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = await walk(v, fieldPath ? `${fieldPath}.${k}` : k);
    }
    return out;
  };

  return (await walk(data, "")) as Record<string, unknown>;
}

/**
 * Recursively refresh live `participants` on all `$identity` fields in a document
 * from the session store on read.
 */
export function refreshIdentityParticipants(
  data: Record<string, unknown>,
  resolveParticipants: (sessionId: string) => string[] | null,
): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map((item) => walk(item));
    if (!isPlainObj(node)) return node;
    if (isIdentityMarkerObject(node) && typeof node.$identity === "string") {
      const sesId = typeof node.sessionId === "string" ? node.sessionId : null;
      if (sesId) {
        const live = resolveParticipants(sesId);
        if (live) {
          return { ...node, participants: live };
        }
      }
      return node;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = walk(v);
    }
    return out;
  };
  return walk(data) as Record<string, unknown>;
}

/**
 * Replace every `$identity` value in a document with `null`, counting them. A sealed identity is
 * bound to the database that minted it, so a copy of the document elsewhere cannot carry it.
 */
export function clearIdentityValues(data: Record<string, unknown>): { data: Record<string, unknown>; cleared: number } {
  let cleared = 0;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!isPlainObj(node)) return node;
    if (isIdentityMarkerObject(node)) {
      cleared += 1;
      return null;
    }
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
  };
  return { data: walk(data) as Record<string, unknown>, cleared };
}
