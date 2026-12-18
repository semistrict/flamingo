import { FlamingoError, PROVIDER_CATALOG, type ResolvedOAuthConfig } from "@flamingo/protocol";
import { getAtFieldPath } from "@flamingo/core";
import type { ApiOAuthClient, ApiTokens } from "./dos/page-apis.ts";

type TokenClient = ApiOAuthClient & Pick<ResolvedOAuthConfig, "tokenAuthMethod" | "tokenBodyFormat" | "refreshUrl" | "pkce">;

/** Database-local clients carry only their endpoint. Shared clients also carry the resolved wire options. */
export function usesPkce(start: { authorizeUrl: string; pkce?: boolean }) {
  return (start.pkce ?? PROVIDER_CATALOG.find(p => p.oauth?.authorizeUrl === start.authorizeUrl)?.oauth?.pkce) !== false;
}

/** Encode a UTF-8 string to base64 (safe for non-Latin1 characters per RFC 7617). */
export function toBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Keep the original response local to the exchange for providers that embed account identity. */
export async function requestTokens(client: TokenClient, params: Record<string, string>, requested: string[] = []) {
  const preset = PROVIDER_CATALOG.find(p => p.oauth?.tokenUrl === client.tokenUrl)?.oauth;
  const authMethod = client.tokenAuthMethod ?? preset?.tokenAuthMethod;
  const basic = authMethod === "basic" || authMethod === "client_secret_basic";
  const json = (client.tokenBodyFormat ?? preset?.tokenBodyFormat) === "json";
  const url = params.grant_type === "refresh_token" ? client.refreshUrl ?? preset?.refreshUrl ?? client.tokenUrl : client.tokenUrl;
  const fields = { ...params };
  if ((client.pkce ?? preset?.pkce) === false) delete fields.code_verifier;
  const headers = new Headers({
    Accept: "application/json",
    "Content-Type": json ? "application/json" : "application/x-www-form-urlencoded",
  });
  let res: Response;
  try {
    if (basic) headers.set("Authorization", "Basic " + toBase64Utf8(client.clientId + ":" + client.clientSecret));
    else Object.assign(fields, { client_id: client.clientId, client_secret: client.clientSecret });
    res = await fetch(url, {
      method: "POST", headers, redirect: "manual",
      body: json ? JSON.stringify(fields) : new URLSearchParams(fields),
    });
  } catch {
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", "The OAuth token endpoint could not be reached.");
  }
  if (res.status >= 300 && res.status < 400) {
    throw new FlamingoError("UNAUTHENTICATED", `The OAuth token endpoint redirected (HTTP ${res.status}); Flamingo does not follow token redirects.`);
  }
  const response = await res.json<Record<string, unknown>>().catch(() => null);
  if (!res.ok || !response || response.error || response.ok === false) {
    throw new FlamingoError("UNAUTHENTICATED", `The provider rejected the token request (HTTP ${res.status}).`);
  }
  const token = (client.tokenResponsePath ? getAtFieldPath(response, client.tokenResponsePath) : response) as
    | Record<string, unknown>
    | undefined;
  if (!token || typeof token.access_token !== "string" || !token.access_token) {
    throw new FlamingoError("UNAUTHENTICATED", "The provider's token response has no access_token.");
  }
  const tokens: ApiTokens = {
    accessToken: token.access_token,
    refreshToken: typeof token.refresh_token === "string" ? token.refresh_token : null,
    expiresAt: typeof token.expires_in === "number" ? Date.now() + token.expires_in * 1000 : null,
    scopes: typeof token.scope === "string" && token.scope.trim() ? token.scope.split(/[\s,]+/).filter(Boolean) : requested,
  };
  return { tokens, response };
}

export async function refreshTokens(client: TokenClient, refreshToken: string, scopes: string[] = []): Promise<ApiTokens> {
  const { tokens } = await requestTokens(client, { grant_type: "refresh_token", refresh_token: refreshToken }, scopes);
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
}
