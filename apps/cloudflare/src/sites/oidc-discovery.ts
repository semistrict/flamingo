import {
  FlamingoError,
  isPublicHttpsUrl,
  type DiscoveredOAuthMetadata,
} from "@flamingo/protocol";
import { readBoundedText } from "../http.ts";

const MAX_DISCOVERY_BYTES = 128 * 1024;
const DISCOVERY_TIMEOUT_MS = 10_000;

function trimTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, "");
}

function discoveryCandidates(issuerUrl: URL): string[] {
  const path = trimTrailingSlashes(issuerUrl.pathname);
  const candidates = [
    `${issuerUrl.origin}${path}/.well-known/openid-configuration`,
  ];
  if (path) {
    // RFC 8414 §3 inserts /.well-known/oauth-authorization-server before the issuer path.
    candidates.push(`${issuerUrl.origin}/.well-known/oauth-authorization-server${path}`);
    candidates.push(`${issuerUrl.origin}${path}/.well-known/oauth-authorization-server`);
  } else {
    candidates.push(`${issuerUrl.origin}/.well-known/oauth-authorization-server`);
  }
  return candidates;
}

function optionalEndpoint(value: unknown, allowedOrigin: string): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (!isPublicHttpsUrl(trimmed)) return null;
  if (new URL(trimmed).origin !== allowedOrigin) return null;
  return trimmed;
}

function stringList(value: unknown, limit = 64): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 256)
      .map((item) => item.trim()),
  )].slice(0, limit);
}

/**
 * SSRF-safe server-side discovery of OpenID Connect Discovery 1.0 and RFC 8414
 * OAuth 2.0 Authorization Server Metadata.
 */
export async function discoverOAuthIssuer(rawIssuer: string): Promise<DiscoveredOAuthMetadata> {
  const trimmed = rawIssuer.trim();
  if (!isPublicHttpsUrl(trimmed)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Issuer must be a public https:// URL on the default port without credentials, query parameters, or fragments.",
    );
  }
  const issuerUrl = new URL(trimmed);
  const normalizedIssuer = `${issuerUrl.origin}${trimTrailingSlashes(issuerUrl.pathname)}`;
  const candidates = discoveryCandidates(issuerUrl);

  let doc: Record<string, unknown> | null = null;
  let lastStatus: number | null = null;

  for (const url of candidates) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
    } catch {
      continue;
    }
    lastStatus = response.status;
    if (response.status >= 300 && response.status < 400) continue;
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
        ? `Could not load OIDC/OAuth discovery metadata from ${issuerUrl.origin} (HTTP ${lastStatus}).`
        : `Could not reach OIDC/OAuth discovery metadata at ${issuerUrl.origin}.`,
      { hint: "Verify the issuer URL supports /.well-known/openid-configuration or /.well-known/oauth-authorization-server, or enter endpoints manually." },
    );
  }

  const reportedIssuer = typeof doc.issuer === "string" && doc.issuer.trim() ? doc.issuer.trim() : normalizedIssuer;
  if (!isPublicHttpsUrl(reportedIssuer) || new URL(reportedIssuer).origin !== issuerUrl.origin) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Discovered metadata returned an issuer on an unexpected origin.",
    );
  }

  const tokenUrl = optionalEndpoint(doc.token_endpoint, issuerUrl.origin);
  if (!tokenUrl) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Discovered metadata did not include a valid HTTPS token_endpoint on the issuer origin.",
    );
  }

  const authorizeUrl = optionalEndpoint(doc.authorization_endpoint, issuerUrl.origin);
  const revocationUrl = optionalEndpoint(doc.revocation_endpoint, issuerUrl.origin);
  const userInfoUrl = optionalEndpoint(doc.userinfo_endpoint, issuerUrl.origin);
  const codeChallengeMethods = stringList(doc.code_challenge_methods_supported, 16);
  const scopesSupported = stringList(doc.scopes_supported, 64);
  const tokenAuthMethodsSupported = stringList(doc.token_endpoint_auth_methods_supported, 16);
  const grantTypesSupported = stringList(doc.grant_types_supported, 16);

  return {
    issuer: reportedIssuer,
    authorizeUrl,
    tokenUrl,
    revocationUrl,
    userInfoUrl,
    scopesSupported,
    pkceSupported: codeChallengeMethods.includes("S256"),
    tokenAuthMethodsSupported,
    grantTypesSupported,
  };
}
