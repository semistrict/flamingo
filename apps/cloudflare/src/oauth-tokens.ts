import { FlamingoError } from "@flamingo/protocol";
import { getAtFieldPath } from "@flamingo/core";
import type { ApiOAuthClient, ApiTokens } from "./dos/page-apis.ts";

/** OAuth token endpoint requests for outside APIs (`flamingo:apis`). */

/** Exchange a grant at the provider's token endpoint. */
export async function requestTokens(client: ApiOAuthClient, params: Record<string, string>, requested: string[] = []): Promise<ApiTokens> {
  let res: Response;
  try {
    res = await fetch(client.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret, ...params }),
      // The body carries the client secret and the grant: never resend it somewhere else.
      redirect: "manual",
    });
  } catch (err) {
    throw new FlamingoError("UPSTREAM_UNAVAILABLE", `The OAuth token endpoint could not be reached: ${String(err)}`);
  }
  if (res.status >= 300 && res.status < 400) {
    throw new FlamingoError("UNAUTHENTICATED", `The OAuth token endpoint redirected (HTTP ${res.status}); Flamingo does not follow token redirects.`);
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const providerError =
    !res.ok || !body || typeof body.error === "string" || body.ok === false
      ? String(body?.error_description ?? body?.error ?? `HTTP ${res.status}`)
      : null;
  if (providerError) {
    throw new FlamingoError("UNAUTHENTICATED", `The provider rejected the token request: ${providerError}`);
  }
  const token = (client.tokenResponsePath ? getAtFieldPath(body, client.tokenResponsePath) : body) as
    | Record<string, unknown>
    | undefined;
  if (!token || typeof token.access_token !== "string") {
    throw new FlamingoError("UNAUTHENTICATED", "The provider's token response has no access_token.");
  }
  return {
    accessToken: token.access_token,
    refreshToken: typeof token.refresh_token === "string" ? token.refresh_token : null,
    expiresAt: typeof token.expires_in === "number" ? Date.now() + token.expires_in * 1000 : null,
    scopes: typeof token.scope === "string" ? token.scope.split(/[\s,]+/).filter(Boolean) : requested,
  };
}

export async function refreshTokens(client: ApiOAuthClient, refreshToken: string, scopes: string[] = []): Promise<ApiTokens> {
  const tokens = await requestTokens(client, { grant_type: "refresh_token", refresh_token: refreshToken }, scopes);
  // Providers that do not rotate refresh tokens omit them from refresh responses.
  return { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
}
