import { decodeBase64UrlJson, isOpaqueAccessToken } from "@bouncer/client";
import { parseApiKey } from "@flamingo/protocol";

/** The JWS `alg` of Post-Quantum ML-DSA-65 (FIPS 204) tokens, which `jose` cannot verify. */
export const ML_DSA_65_ALG = "ML-DSA-65";

export function extractOrgFromOAuthToken(token: string): string | null {
  const match = /^flgo_((?:org|tnt)_[A-Za-z0-9]+)_[a-fA-F0-9]{16,128}$/.exec(token);
  return match ? match[1]! : null;
}

function decodeJwtSegmentJsonUnsafe<T>(jwt: string, index: 0 | 1): T | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    return decodeBase64UrlJson<T>(parts[index]!);
  } catch {
    // Not a JWT segment: the caller falls through to the next credential type.
    return null;
  }
}

export function decodeJwtHeaderUnsafe(jwt: string): { alg?: string; typ?: string; kid?: string } | null {
  return decodeJwtSegmentJsonUnsafe<{ alg?: string; typ?: string; kid?: string }>(jwt, 0);
}

export function decodeJwtPayloadUnsafe(jwt: string): Record<string, unknown> | null {
  return decodeJwtSegmentJsonUnsafe<Record<string, unknown>>(jwt, 1);
}

export function isJwtFromIssuer(jwt: string, issuer: string): boolean {
  const payload = decodeJwtPayloadUnsafe(jwt);
  if (!payload || typeof payload.iss !== "string") return false;
  return payload.iss.replace(/\/+$/, "") === issuer.replace(/\/+$/, "");
}

/**
 * Whether a bearer token is a Bouncer access token: opaque (`bat_...` or 12-char Crockford Base32
 * short token), or an `at+jwt` from Bouncer's issuer.
 */
export function isBouncerAccessToken(token: string, bouncerIssuer: string): boolean {
  if (isOpaqueAccessToken(token)) return true;
  return token.split(".").length === 3 && isJwtFromIssuer(token, bouncerIssuer) && isAccessTokenJwt(token);
}

/** Whether a JWT declares itself an OAuth access token (`typ: "at+jwt"`). */
export function isAccessTokenJwt(jwt: string): boolean {
  const header = decodeJwtHeaderUnsafe(jwt);
  const typ = typeof header?.typ === "string" ? header.typ.toLowerCase() : "";
  return typ === "at+jwt" || typ === "application/at+jwt";
}

/**
 * Whether a credential is a person's own sign-in: an API key, or an ID token of any provider. Every
 * other kind is an access token, which a client holds for a while on someone's behalf.
 */
export function isPersonalCredential(token: string): boolean {
  if (parseApiKey(token)) return true;
  return decodeJwtHeaderUnsafe(token) !== null && !isAccessTokenJwt(token);
}
