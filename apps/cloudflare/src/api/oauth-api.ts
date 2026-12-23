import { doNames, FLAMINGO_MCP_SCOPES, FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { bearerTokenFrom } from "../http.ts";
import { getSignInProvider } from "../sign-in/index.ts";
import { validateOAuthRedirectUri } from "../dos/org-oauth/clients.ts";
import { DEVICE_LOGIN_METADATA, handleDeviceLoginRequest, redeemDeviceLoginGrant } from "./device-login-api.ts";
import { readOAuthParams, resolveApprover } from "./oauth-shared.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";
import { JWT_BEARER_GRANT, tokenForAssertion } from "../trusted-issuers/token.ts";
import { apiSession } from "./shared.ts";

export async function handleOAuthRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const deviceLogin = await handleDeviceLoginRequest(request, env, url, apiSession);
  if (deviceLogin) return deviceLogin;

  if (url.pathname === "/.well-known/oauth-authorization-server") {
    return Response.json({
      issuer: url.origin,
      authorization_endpoint: `${url.origin}/oauth/authorize`,
      token_endpoint: `${url.origin}/oauth/token`,
      registration_endpoint: `${url.origin}/oauth/register`,
      response_types_supported: ["code"],
      device_authorization_endpoint: `${url.origin}${DEVICE_LOGIN_METADATA.authorizationPath}`,
      revocation_endpoint: `${url.origin}${DEVICE_LOGIN_METADATA.revocationPath}`,
      grant_types_supported: ["authorization_code", "client_credentials", JWT_BEARER_GRANT, ...DEVICE_LOGIN_METADATA.grantTypes],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      scopes_supported: [...FLAMINGO_MCP_SCOPES],
    });
  }

  if (url.pathname === "/oauth/register" && request.method === "POST") {
    const body = (await request.json()) as {
      org_id?: string;
      client_name?: string;
      redirect_uris?: string[];
      token_endpoint_auth_method?: string;
      grant_types?: string[];
      scope?: string;
    };
    const orgId = body.org_id ?? url.searchParams.get("org_id");
    if (!orgId) {
      // Clients live in one organization's OrgDO: there is no org-less client registry.
      const provider = getSignInProvider(env);
      throw new FlamingoError("INVALID_QUERY", "org_id is required for OAuth client registration.", {
        hint: provider.configured
          ? `MCP clients should register with ${provider.name}, the authorization server named in /.well-known/oauth-protected-resource/mcp. Flamingo's own /oauth/register is for clients of one organization (pass its org_id).`
          : "Pass the org_id of the organization the client is for. To sign in the Flamingo CLI, run: npx @semistrict/flamingo login --device",
      });
    }
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    const client = await orgStub.registerOAuthClient({
      client_name: body.client_name,
      redirect_uris: body.redirect_uris ?? [],
      token_endpoint_auth_method: body.token_endpoint_auth_method,
      grant_types: body.grant_types,
      scope: body.scope,
    });
    return Response.json(client, { status: 201 });
  }

  if (url.pathname === "/oauth/authorize" && request.method === "POST") {
    const params = await readOAuthParams(request);
    const session = await apiSession(request, env);
    const orgId = params.org_id || session?.orgId;
    const clientId = params.client_id;
    const redirectUri = params.redirect_uri;
    const codeChallenge = params.code_challenge;
    const codeChallengeMethod = params.code_challenge_method ?? "S256";
    const userToken = bearerTokenFrom(request) ?? params.user_token ?? null;

    if (!orgId || !clientId || !redirectUri || !codeChallenge) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Missing required OAuth 2.1 authorize params (org_id, client_id, redirect_uri, code_challenge).",
      );
    }

    const redirectTarget = validateOAuthRedirectUri(redirectUri);

    const { uid } = await resolveApprover(env, request, url, {
      session,
      token: userToken,
      orgId,
      databaseId: params.database_id,
      sessionId: params.session_id,
    });

    const requestedScopes = (params.scope ?? "org:read data:read data:write")
      .split(/\s+/)
      .filter(Boolean);
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    const { code, expiresIn } = await orgStub.createAuthorizationCode({
      clientId,
      redirectUri,
      userId: uid,
      codeChallenge,
      codeChallengeMethod,
      scopes: requestedScopes,
      resource: params.resource,
      databaseId: params.database_id,
      sessionId: params.session_id,
    });

    redirectTarget.searchParams.set("code", code);
    if (params.state) redirectTarget.searchParams.set("state", params.state);

    if (request.headers.get("Accept")?.includes("application/json")) {
      return Response.json(
        { code, state: params.state ?? null, redirect_uri: redirectTarget.toString(), expires_in: expiresIn },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    return Response.redirect(redirectTarget.toString(), 302);
  }

  if (url.pathname === "/oauth/token" && request.method === "POST") {
    const body = await readOAuthParams(request);
    const deviceTokens = await redeemDeviceLoginGrant(env, body);
    if (deviceTokens) return deviceTokens;
    if (body.grant_type === JWT_BEARER_GRANT) {
      const token = await tokenForAssertion(env, body.assertion, resolvePrimaryOrigin(env, url));
      return Response.json(token, { headers: { "Cache-Control": "no-store" } });
    }
    if (!body.org_id) {
      throw new FlamingoError("INVALID_QUERY", "org_id is required on /oauth/token.");
    }
    const orgStub = env.ORG_DO.getByName(doNames.org(body.org_id));

    if (body.grant_type === "client_credentials") {
      if (!body.client_id || !body.client_secret) {
        throw new FlamingoError(
          "UNAUTHENTICATED",
          "Expected client_id and client_secret for grant_type='client_credentials'.",
        );
      }
      const tokenRes = await orgStub.exchangeAgentClientCredentials({
        clientId: body.client_id,
        clientSecret: body.client_secret,
        scope: body.scope,
        databaseId: body.database_id,
        sessionId: body.session_id,
      });
      return Response.json(tokenRes, { headers: { "Cache-Control": "no-store" } });
    }

    if (body.grant_type === "authorization_code") {
      if (!body.code || !body.client_id || !body.redirect_uri || !body.code_verifier) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Expected code, client_id, redirect_uri, and code_verifier for grant_type='authorization_code'.",
        );
      }
      const tokenRes = await orgStub.exchangeAuthorizationCode({
        code: body.code,
        clientId: body.client_id,
        redirectUri: body.redirect_uri,
        codeVerifier: body.code_verifier,
      });
      return Response.json(tokenRes, { headers: { "Cache-Control": "no-store" } });
    }

    throw new FlamingoError(
      "INVALID_QUERY",
      `Unsupported grant_type. Use 'authorization_code' (with S256 PKCE), 'client_credentials', '${JWT_BEARER_GRANT}', a device code, or 'refresh_token' (device logins).`,
    );
  }
  return null;
}
