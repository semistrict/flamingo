import { calculateJwkThumbprint, exportJWK, importPKCS8, SignJWT, type JWK } from "jose";
import { FlamingoError } from "@flamingo/protocol";
import type { Env } from "./env.ts";

/**
 * Flamingo as an OpenID Connect issuer for keyless cloud workload identity: it signs short-lived
 * RS256 JWTs naming an organization or a specific connection instance and publishes the discovery
 * document (`/.well-known/openid-configuration`) and JWKS (`/.well-known/jwks.json`) that cloud
 * providers (such as AWS IAM OIDC / STS `AssumeRoleWithWebIdentity`) fetch to verify them.
 *
 * Unrelated to `/.well-known/oauth-authorization-server` (which serves `/mcp`) and
 * `/.well-known/bouncer.json` (which serves Bouncer origin identity).
 */

export const OPENID_CONFIGURATION_PATH = "/.well-known/openid-configuration";
export const WORKLOAD_JWKS_PATH = "/.well-known/jwks.json";
export const DEFAULT_WORKLOAD_AUDIENCE = "sts.amazonaws.com";
/** Maximum and default workload token lifetime (5 minutes): long enough for STS, short if leaked. */
export const WORKLOAD_TOKEN_TTL_SECONDS = 300;
const ALG = "RS256";
const SUBJECT_SEGMENT_PATTERN = /^[^\s:]+$/;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackOrTestHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    LOOPBACK_HOSTS.has(lower) ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".test")
  );
}

function normalizeWorkloadOrigin(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.protocol === "https:") return parsed.origin;
  if (parsed.protocol === "http:" && isLoopbackOrTestHostname(parsed.hostname)) {
    return parsed.origin;
  }
  return null;
}

/**
 * Single canonical OIDC workload identity issuer helper.
 *
 * Prefers a non-empty HTTPS `env.PUBLIC_ORIGIN` (treating blank/whitespace values as unset);
 * otherwise falls back in order through `fallbackOrigins` (org's stored `app_origin`, then
 * request origin). Refuses non-HTTPS origins unless loopback/test so trust policy display,
 * test probes, discovery, and runtime STS exchanges always mint identical `iss`.
 */
export function canonicalWorkloadIssuer(
  env: Pick<Env, "PUBLIC_ORIGIN">,
  ...fallbackOrigins: Array<string | null | undefined>
): string | null {
  const configuredRaw = env.PUBLIC_ORIGIN?.trim();
  if (configuredRaw) {
    const normalized = normalizeWorkloadOrigin(configuredRaw);
    if (!normalized) {
      throw new FlamingoError(
        "INTERNAL_ERROR",
        "PUBLIC_ORIGIN must be a valid HTTPS origin for OIDC workload identity.",
        {
          retryable: false,
          hint: "Set PUBLIC_ORIGIN to your deployment's canonical https:// origin (for example https://flamingo.example.com).",
        },
      );
    }
    return normalized;
  }

  for (const candidate of fallbackOrigins) {
    const trimmed = candidate?.trim();
    if (!trimmed) continue;
    const normalized = normalizeWorkloadOrigin(trimmed);
    if (normalized) return normalized;
  }
  return null;
}

/** The issuer URL: canonical HTTPS public origin when configured, else the request origin. */
export function workloadIssuer(env: Pick<Env, "PUBLIC_ORIGIN">, requestOrigin: string): string {
  const resolved = canonicalWorkloadIssuer(env, requestOrigin);
  if (!resolved) {
    throw new FlamingoError(
      "INTERNAL_ERROR",
      "Workload identity requires an HTTPS issuer origin.",
      {
        retryable: false,
        hint: "Configure PUBLIC_ORIGIN with your deployment's canonical https:// origin.",
      },
    );
  }
  return resolved;
}

function assertSubjectSegment(name: string, value: string): string {
  if (!value || !SUBJECT_SEGMENT_PATTERN.test(value)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Workload identity ${name} must be non-empty and cannot contain ':' or whitespace.`,
      { details: { field: name } },
    );
  }
  return value;
}

/** Organization-level OIDC `sub` claim (`org:<orgId>`). */
export function workloadOrgSubject(orgId: string): string {
  return `org:${assertSubjectSegment("orgId", orgId)}`;
}

/**
 * Connection-pinned OIDC `sub` claim (`org:<orgId>:connection:<connectionInstanceId>`).
 *
 * Pinning each cloud IAM role trust policy to an immutable connection instance ID prevents
 * lateral movement between roles inside the same organization.
 */
export function workloadConnectionSubject(orgId: string, connectionInstanceId: string): string {
  return `org:${assertSubjectSegment("orgId", orgId)}:connection:${assertSubjectSegment(
    "connectionInstanceId",
    connectionInstanceId,
  )}`;
}

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicJwk: JWK;
}

const signingKeys = new Map<string, Promise<SigningKey>>();

function notConfigured(): FlamingoError {
  return new FlamingoError("INTERNAL_ERROR", "Workload identity is not configured on this deployment.", {
    retryable: false,
    hint: "Set the WORKLOAD_IDENTITY_KEY Worker secret (an RS256 PKCS#8 PEM private key) to enable OIDC workload identity federation.",
  });
}

/** The configured RS256 signing key, its public JWK (private fields stripped), and RFC 7638 `kid`. */
function signingKey(env: Env): Promise<SigningKey> {
  const pem = env.WORKLOAD_IDENTITY_KEY?.trim();
  if (!pem) throw notConfigured();
  let key = signingKeys.get(pem);
  if (!key) {
    key = (async () => {
      const privateKey = await importPKCS8(pem, ALG, { extractable: true });
      const { kty, n, e } = await exportJWK(privateKey);
      const publicJwk: JWK = { kty, n, e };
      const kid = await calculateJwkThumbprint(publicJwk);
      return { kid, privateKey, publicJwk: { ...publicJwk, kid, alg: ALG, use: "sig" } };
    })();
    key.catch(() => signingKeys.delete(pem));
    signingKeys.set(pem, key);
  }
  return key;
}

export interface MintWorkloadTokenInput {
  issuer: string;
  subject: string;
  audience: string;
  /** Lifetime in seconds (`1..300`; defaults to `300`). */
  ttlSeconds?: number;
}

/**
 * Mint a short-lived RS256 OIDC workload identity JWT (`iss`, `sub`, `aud`, `iat`, `nbf`, `exp`, `jti`)
 * signed by `env.WORKLOAD_IDENTITY_KEY` with its RFC 7638 JWK thumbprint `kid`.
 */
export async function mintWorkloadToken(env: Env, input: MintWorkloadTokenInput): Promise<string> {
  const issuer = input.issuer.trim().replace(/\/+$/, "");
  const subject = input.subject.trim();
  const audience = input.audience.trim();
  if (!issuer || !subject || !audience) {
    throw new FlamingoError("INVALID_QUERY", "Workload identity tokens require non-empty issuer, subject, and audience.");
  }

  const ttlSeconds = input.ttlSeconds ?? WORKLOAD_TOKEN_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > WORKLOAD_TOKEN_TTL_SECONDS) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Workload identity token ttlSeconds must be an integer between 1 and ${WORKLOAD_TOKEN_TTL_SECONDS}.`,
      { details: { ttlSeconds, maxTtlSeconds: WORKLOAD_TOKEN_TTL_SECONDS } },
    );
  }

  const { kid, privateKey } = await signingKey(env);
  const nowSec = Math.floor(Date.now() / 1000);

  return new SignJWT({})
    .setProtectedHeader({ alg: ALG, kid, typ: "JWT" })
    .setIssuer(issuer)
    .setSubject(subject)
    .setAudience(audience)
    .setIssuedAt(nowSec)
    .setNotBefore(nowSec)
    .setExpirationTime(nowSec + ttlSeconds)
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}

export interface WorkloadOpenIdConfiguration {
  issuer: string;
  jwks_uri: string;
  response_types_supported: ["id_token"];
  subject_types_supported: ["public"];
  id_token_signing_alg_values_supported: [typeof ALG];
  claims_supported: ["iss", "sub", "aud", "iat", "nbf", "exp", "jti"];
}

/** Build the OpenID Connect discovery metadata document for this deployment. */
export function getWorkloadOpenIdConfiguration(env: Env, requestOrigin: string): WorkloadOpenIdConfiguration {
  const issuer = workloadIssuer(env, requestOrigin);
  return {
    issuer,
    jwks_uri: `${issuer}${WORKLOAD_JWKS_PATH}`,
    response_types_supported: ["id_token"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: [ALG],
    claims_supported: ["iss", "sub", "aud", "iat", "nbf", "exp", "jti"],
  };
}

/** Build the public JWKS document publishing the active RS256 signing key. */
export async function getWorkloadJwks(env: Env): Promise<{ keys: [JWK] }> {
  const { publicJwk } = await signingKey(env);
  return { keys: [publicJwk] };
}
