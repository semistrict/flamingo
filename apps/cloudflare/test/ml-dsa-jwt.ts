import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** A fresh ML-DSA-65 key pair and its public AKP JWK. */
export function createMlDsa65TestKey(kid: string) {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  const { publicKey, secretKey } = ml_dsa65.keygen(seed);
  const jwk = {
    kty: "AKP" as const,
    alg: "ML-DSA-65" as const,
    use: "sig" as const,
    kid,
    pub: toB64Url(publicKey),
  };
  return { kid, seed, publicKey, secretKey, jwk };
}

/** Sign a compact ML-DSA-65 JWS; `iat` and a one-hour `exp` default in. */
export function signMlDsa65TestJwt(
  secretKey: Uint8Array,
  header: { alg?: string; typ?: string; kid: string },
  payload: Record<string, unknown>,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const fullHeader = { alg: "ML-DSA-65", ...header };
  const fullPayload = { iat: nowSec, exp: nowSec + 3600, ...payload };
  const h = toB64Url(encoder.encode(JSON.stringify(fullHeader)));
  const p = toB64Url(encoder.encode(JSON.stringify(fullPayload)));
  const sig = ml_dsa65.sign(encoder.encode(`${h}.${p}`), secretKey);
  return `${h}.${p}.${toB64Url(sig)}`;
}

/** Verify a compact ML-DSA-65 JWS against a public key; returns its header and payload, or `null`. */
export function verifyMlDsa65TestJwt(
  jwt: string,
  publicKey: Uint8Array,
): { header: Record<string, unknown>; payload: Record<string, unknown> } | null {
  const [h, p, sig] = jwt.split(".");
  if (!h || !p || !sig) return null;
  if (!ml_dsa65.verify(fromB64Url(sig), encoder.encode(`${h}.${p}`), publicKey)) return null;
  return {
    header: JSON.parse(decoder.decode(fromB64Url(h))) as Record<string, unknown>,
    payload: JSON.parse(decoder.decode(fromB64Url(p))) as Record<string, unknown>,
  };
}

/** Decode a compact JWS's header without verifying it. */
export function decodeJwtHeader(jwt: string): Record<string, unknown> {
  return JSON.parse(decoder.decode(fromB64Url(jwt.split(".")[0]!))) as Record<string, unknown>;
}
