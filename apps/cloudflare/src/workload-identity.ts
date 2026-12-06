import { calculateJwkThumbprint, exportJWK, importPKCS8, SignJWT, type JWK } from "jose";
import { FlamingoError, workloadSubject } from "@flamingo/protocol";
import type { Env } from "./env.ts";

/**
 * Flamingo as an OpenID Connect issuer for workload identity: it signs short-lived tokens naming
 * an organization (`sub` = `org:<orgId>`) and publishes the discovery document and JWKS a cloud
 * provider fetches to verify them. Customers trust these tokens in their own cloud account (an IAM
 * role trusting this issuer and subject), so Flamingo reaches their KMS key without holding any of
 * their credentials. Unrelated to `/.well-known/oauth-authorization-server`, which serves `/mcp`.
 */

export const OPENID_CONFIGURATION_PATH = "/.well-known/openid-configuration";
export const WORKLOAD_JWKS_PATH = "/.well-known/jwks.json";
/** How long a workload token is valid: long enough for one STS call, short if it leaks. */
export const WORKLOAD_TOKEN_TTL_SECONDS = 300;
const ALG = "RS256";

/** The issuer URL: the canonical public origin when configured, else the origin serving this request. */
export function workloadIssuer(env: Env, requestOrigin: string): string {
  return (env.PUBLIC_ORIGIN ?? requestOrigin).replace(/\/+$/, "");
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
    hint: "Set the WORKLOAD_IDENTITY_KEY Worker secret (an RSA private key, PKCS#8 PEM) to use customer-managed encryption keys.",
  });
}

/** The configured RS256 signing key, its public JWK and `kid` (the RFC 7638 thumbprint). */
function signingKey(env: Env): Promise<SigningKey> {
  const pem = env.WORKLOAD_IDENTITY_KEY;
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

/** A signed token for `orgId`, presented to the customer's cloud (`AssumeRoleWithWebIdentity`). */
export async function mintWorkloadToken(
  env: Env,
  input: { issuer: string; orgId: string; audience: string },
): Promise<string> {
  const { kid, privateKey } = await signingKey(env);
  return new SignJWT({})
    .setProtectedHeader({ alg: ALG, kid, typ: "JWT" })
    .setIssuer(input.issuer)
    .setSubject(workloadSubject(input.orgId))
    .setAudience(input.audience)
    .setIssuedAt()
    .setNotBefore("0s")
    .setExpirationTime(`${WORKLOAD_TOKEN_TTL_SECONDS}s`)
    .setJti(crypto.randomUUID())
    .sign(privateKey);
}

/** Serve the OpenID discovery document and JWKS; `null` for any other request. */
export async function handleWorkloadIdentityRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== OPENID_CONFIGURATION_PATH && url.pathname !== WORKLOAD_JWKS_PATH) return null;
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (!env.WORKLOAD_IDENTITY_KEY) {
    return Response.json(
      new FlamingoError("NOT_FOUND", "This deployment does not issue workload identity tokens.").toEnvelope(),
      { status: 404 },
    );
  }
  const headers = { "Cache-Control": "public, max-age=300" };
  const issuer = workloadIssuer(env, url.origin);
  if (url.pathname === OPENID_CONFIGURATION_PATH) {
    return Response.json(
      {
        issuer,
        jwks_uri: `${issuer}${WORKLOAD_JWKS_PATH}`,
        response_types_supported: ["id_token"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: [ALG],
        claims_supported: ["iss", "sub", "aud", "iat", "nbf", "exp", "jti"],
      },
      { headers },
    );
  }
  return Response.json({ keys: [(await signingKey(env)).publicJwk] }, { headers });
}
