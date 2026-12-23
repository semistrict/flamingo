import { createRemoteJWKSet } from "jose";
import { FlamingoError } from "@flamingo/protocol";
import { readBoundedText } from "../http.ts";

export interface OidcDiscoveryDocument {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  revocationEndpoint: string | null;
  endSessionEndpoint: string | null;
}

interface CachedDiscovery {
  doc: OidcDiscoveryDocument;
  expiresAt: number;
}

const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_DISCOVERY_BYTES = 128 * 1024;

const discoveryCache = new Map<string, CachedDiscovery>();
const inFlightDiscovery = new Map<string, Promise<OidcDiscoveryDocument>>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function isValidHttpUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function discoveryUrlsFor(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  const candidates = [`${url.origin}${path}/.well-known/openid-configuration`];
  if (path) {
    candidates.push(`${url.origin}/.well-known/oauth-authorization-server${path}`);
    candidates.push(`${url.origin}${path}/.well-known/oauth-authorization-server`);
  } else {
    candidates.push(`${url.origin}/.well-known/oauth-authorization-server`);
  }
  return candidates;
}

async function fetchDiscovery(issuer: string): Promise<OidcDiscoveryDocument> {
  const normalized = issuer.replace(/\/+$/, "");
  if (!isValidHttpUrl(normalized)) {
    throw new FlamingoError("INTERNAL_ERROR", `OIDC_ISSUER '${issuer}' is not a valid http(s) URL.`);
  }

  let doc: Record<string, unknown> | null = null;
  let lastStatus: number | null = null;
  let lastError: unknown = null;

  for (const candidate of discoveryUrlsFor(normalized)) {
    let response: Response;
    try {
      response = await fetch(candidate, {
        method: "GET",
        redirect: "manual",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
    } catch (err) {
      lastError = err;
      continue;
    }
    lastStatus = response.status;
    if (!response.ok) continue;
    const { text, truncated } = await readBoundedText(response, MAX_DISCOVERY_BYTES);
    if (truncated) continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        doc = parsed as Record<string, unknown>;
        break;
      }
    } catch {
      continue;
    }
  }

  if (!doc) {
    throw new FlamingoError(
      "UPSTREAM_UNAVAILABLE",
      lastStatus
        ? `Could not load OIDC discovery metadata from ${normalized} (HTTP ${lastStatus}).`
        : `Could not reach OIDC discovery metadata at ${normalized}.`,
      {
        retryable: true,
        ...(lastError ? { cause: lastError } : {}),
        hint: "Verify OIDC_ISSUER serves /.well-known/openid-configuration and is reachable from Flamingo.",
      },
    );
  }

  const reportedIssuer =
    typeof doc.issuer === "string" && doc.issuer.trim()
      ? doc.issuer.trim().replace(/\/+$/, "")
      : normalized;
  if (reportedIssuer !== normalized) {
    throw new FlamingoError(
      "INTERNAL_ERROR",
      `OIDC discovery metadata issuer '${reportedIssuer}' does not match configured OIDC_ISSUER '${normalized}'.`,
    );
  }

  const authorizationEndpoint = isValidHttpUrl(doc.authorization_endpoint)
    ? doc.authorization_endpoint.trim()
    : null;
  const tokenEndpoint = isValidHttpUrl(doc.token_endpoint) ? doc.token_endpoint.trim() : null;
  const jwksUri = isValidHttpUrl(doc.jwks_uri) ? doc.jwks_uri.trim() : null;

  if (!authorizationEndpoint || !tokenEndpoint || !jwksUri) {
    throw new FlamingoError(
      "INTERNAL_ERROR",
      `OIDC discovery metadata at ${normalized} is missing authorization_endpoint, token_endpoint, or jwks_uri.`,
    );
  }

  return {
    issuer: reportedIssuer,
    authorizationEndpoint,
    tokenEndpoint,
    jwksUri,
    userinfoEndpoint: isValidHttpUrl(doc.userinfo_endpoint) ? doc.userinfo_endpoint.trim() : null,
    revocationEndpoint: isValidHttpUrl(doc.revocation_endpoint) ? doc.revocation_endpoint.trim() : null,
    endSessionEndpoint: isValidHttpUrl(doc.end_session_endpoint) ? doc.end_session_endpoint.trim() : null,
  };
}

/**
 * Discover and cache OpenID Connect metadata for the operator-configured `OIDC_ISSUER`.
 * Allows private/internal issuers (e.g. local test stacks or self-hosted IdPs behind custom CAs).
 */
export async function getOidcDiscovery(issuer: string): Promise<OidcDiscoveryDocument> {
  const key = issuer.replace(/\/+$/, "");
  const now = Date.now();
  const cached = discoveryCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.doc;
  }

  let pending = inFlightDiscovery.get(key);
  if (!pending) {
    pending = fetchDiscovery(key)
      .then((doc) => {
        discoveryCache.set(key, { doc, expiresAt: Date.now() + DISCOVERY_TTL_MS });
        return doc;
      })
      .finally(() => {
        inFlightDiscovery.delete(key);
      });
    inFlightDiscovery.set(key, pending);
  }
  return pending;
}

/** Return a cached `jose` remote JWKS verifier for `jwksUri`. */
export function getOidcJwks(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
  let jwks = jwksCache.get(jwksUri);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(jwksUri));
    jwksCache.set(jwksUri, jwks);
  }
  return jwks;
}

/** Clear cached OIDC discovery & JWKS handles (for tests). */
export function clearOidcDiscoveryCache(): void {
  discoveryCache.clear();
  inFlightDiscovery.clear();
  jwksCache.clear();
}
