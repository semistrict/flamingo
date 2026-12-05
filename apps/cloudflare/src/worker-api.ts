import { newWorkersRpcResponse } from "capnweb";
import {
  createId,
  doNames,
  FlamingoError,
  MAX_PROXY_ASSET_BYTES,
  type TenantOverview,
} from "@flamingo/protocol";
import { buildAssetObjectKey, sha256Hex, timingSafeEqualStrings } from "@flamingo/core";
import type { Env } from "./env.ts";
import { bearerTokenFrom, isSameOriginRequest, jsonError } from "./http.ts";
import { isAccessTokenJwt, resolveAuthContext, resolveAuthFromBouncerSession } from "./auth.ts";
import {
  bouncerApi,
  buildProtectedResourceMetadata,
  buildWellKnownBouncerJson,
  completeBouncerCallback,
  createBouncerAgentClient,
  getBouncerClient,
  handleBouncerLogout,
  isBouncerSuperadmin,
  mintBouncerAgentToken,
  readBouncerSession,
  rotateAndMintBouncerAgentToken,
  startBouncerLogin,
  switchBouncerOrgSession,
  verifyBouncerAccessToken,
  verifyBouncerIdToken,
} from "./bouncer.ts";
import { FlamingoRpcRoot } from "./rpc-gateway.ts";
import { createDatabaseFromTemplate, setDatabaseTemplate } from "./templates.ts";
import { handleMcpRequest } from "./mcp-handler.ts";
import { getEmbeddedDoc } from "./docs-bundle.ts";
import { handleApiRequest, hasScope } from "./sites/apis.ts";
import { handleBundleRequest } from "./sites/bundles.ts";
import { handleNpmRequest } from "./sites/npm.ts";
import { handleSitePageRequest } from "./sites/pages.ts";
import { handleSecretRequestPage } from "./sites/secret-requests.ts";
import { resolveSiteViewer, siteViewerAuth } from "./sites/viewer.ts";

const REALTIME_PATTERN = new URLPattern({
  pathname: "/v1/(orgs|tenants)/:tenantId/dbs/:databaseId/realtime",
});
const ASSET_UPLOAD_PATTERN = new URLPattern({
  pathname: "/v1/(orgs|tenants)/:tenantId/dbs/:databaseId/assets/upload",
});
const DOCS_PATTERN = new URLPattern({ pathname: "/docs/:slug" });
const CONSOLE_AGENT_TOKEN_RE = /^\/api\/console\/agents\/([^/]+)\/token$/;
const CONSOLE_AGENT_DELETE_RE = /^\/api\/console\/agents\/([^/]+)$/;
const CONSOLE_INVITE_DELETE_RE = /^\/api\/console\/orgs\/invitations\/([^/]+)$/;


/**
 * Handles all native Flamingo backend/protocol/site/auth/MCP/RPC routes directly
 * at the Worker edge without React SSR overhead.
 * Returns `null` for browser UI routes (e.g. `GET /`, `GET /oauth/authorize`,
 * TanStack Start `/_serverFn/*`, and static assets) so `src/server.ts` delegates them
 * to TanStack Start.
 */
export async function handleWorkerApiRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  try {
    const url = new URL(request.url);

    // 0a. Bouncer OIDC Login, Callback, Session Inspection, Logout
    if (url.pathname === "/auth/login" && request.method === "GET") {
      return await startBouncerLogin(request, env);
    }
    if (url.pathname === "/auth/callback" && request.method === "GET") {
      return await completeBouncerCallback(request, env);
    }
    if (
      url.pathname === "/auth/logout" &&
      (request.method === "GET" || request.method === "POST")
    ) {
      return await handleBouncerLogout(request, env);
    }
    if (url.pathname === "/auth/me" && request.method === "GET") {
      const bearer = bearerTokenFrom(request);
      if (bearer) {
        const auth = await resolveAuthContext(env, {
          tenantId: url.searchParams.get("tenant_id") ?? undefined,
          token: bearer,
          origin: url.origin,
        });
        const tenantStub = env.ORG_DO.getByName(doNames.org(auth.tenantId));
        const overview = await tenantStub.getOverview();
        return Response.json(
          {
            authenticated: true,
            authMethod: "bearer",
            user: {
              id: auth.uid,
              principalType: auth.principalType,
              issuer: auth.issuer,
              roles: auth.member?.roles ?? [],
              claims: auth.claims,
            },
            tenant: overview,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess) {
        return Response.json(
          { authenticated: false, loginUrl: `${url.origin}/auth/login` },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      const tenantStub = env.ORG_DO.getByName(doNames.org(bouncerSess.session.tenantId));
      const overview = await tenantStub.getOverview();
      const headers = new Headers({ "Cache-Control": "no-store" });
      if (bouncerSess.refreshedCookieHeader) {
        headers.set("Set-Cookie", bouncerSess.refreshedCookieHeader);
      }
      return Response.json(
        {
          authenticated: true,
          authMethod: "bouncer_session",
          user: {
            id: bouncerSess.session.userId,
            bouncerSub: bouncerSess.session.bouncerSub,
            issuer: bouncerSess.session.issuer,
            name: bouncerSess.session.name,
            username: bouncerSess.session.username,
            roles: bouncerSess.session.roles,
            permissions: bouncerSess.session.permissions,
            orgId: bouncerSess.session.orgId,
            orgName: bouncerSess.session.orgName,
            superadmin: await isBouncerSuperadmin(env, bouncerSess.session, url.origin),
          },
          tenant: overview,
        },
        { headers },
      );
    }

    // One-click "use this template" links (e.g. from the docs): sign in, create, open the inspector.
    const useTemplateMatch = /^\/templates\/([^/]+)\/use$/.exec(url.pathname);
    if (useTemplateMatch && request.method === "GET") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess) {
        const loginUrl = new URL("/auth/login", url.origin);
        loginUrl.searchParams.set("return_to", url.pathname);
        return Response.redirect(loginUrl.toString(), 302);
      }
      const caller = await resolveAuthFromBouncerSession(env, bouncerSess.session);
      const created = await createDatabaseFromTemplate(env, caller, {
        template: decodeURIComponent(useTemplateMatch[1]!),
      });
      return Response.redirect(new URL(`/databases/${encodeURIComponent(created.id)}`, url.origin).toString(), 302);
    }

    // Superadmin API: Bouncer admins (BOUNCER_ADMINS), across every organization.
    const superadminTemplateMatch = /^\/v1\/superadmin\/orgs\/([^/]+)\/databases\/([^/]+)\/template$/.exec(url.pathname);
    if (superadminTemplateMatch && (request.method === "PUT" || request.method === "DELETE")) {
      await requireSuperadmin(request, env, url.origin);
      const body =
        request.method === "PUT"
          ? ((await request.json()) as { title?: string; description?: string; visibility?: string })
          : null;
      if (body && body.visibility !== "org" && body.visibility !== "public") {
        throw new FlamingoError("INVALID_QUERY", "Template 'visibility' must be 'org' or 'public'.");
      }
      const template = await setDatabaseTemplate(
        env,
        decodeURIComponent(superadminTemplateMatch[1]!),
        decodeURIComponent(superadminTemplateMatch[2]!),
        body ? { title: body.title ?? "", description: body.description } : null,
        body?.visibility === "public" ? "public" : "org",
      );
      return Response.json({ template }, { headers: { "Cache-Control": "no-store" } });
    }
    const superadminDbsMatch = /^\/v1\/superadmin\/orgs\/([^/]+)\/databases$/.exec(url.pathname);
    const superadminSqlMatch = /^\/v1\/superadmin\/orgs\/([^/]+)\/databases\/([^/]+)\/sql$/.exec(url.pathname);
    if (url.pathname === "/v1/superadmin/me" && request.method === "GET") {
      const { userId } = await requireSuperadmin(request, env, url.origin);
      return Response.json(
        { superadmin: true, userId },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (superadminDbsMatch && request.method === "GET") {
      await requireSuperadmin(request, env, url.origin);
      const orgId = decodeURIComponent(superadminDbsMatch[1]!);
      const { databases } = (await env.ORG_DO.getByName(doNames.org(orgId)).getOverview()) as TenantOverview;
      return Response.json({ orgId, databases }, { headers: { "Cache-Control": "no-store" } });
    }
    if (superadminSqlMatch && request.method === "POST") {
      await requireSuperadmin(request, env, url.origin);
      const orgId = decodeURIComponent(superadminSqlMatch[1]!);
      const databaseId = decodeURIComponent(superadminSqlMatch[2]!);
      const body = (await request.json()) as { statements?: Array<{ sql?: unknown; params?: unknown }> };
      const statements = (body.statements ?? []).map((st, i) => {
        if (typeof st.sql !== "string" || !st.sql.trim() || (st.params !== undefined && !Array.isArray(st.params))) {
          throw new FlamingoError("INVALID_QUERY", `statements[${i}] needs a non-empty 'sql' string and optional 'params' array.`);
        }
        return { sql: st.sql, params: st.params as unknown[] | undefined };
      });
      if (statements.length === 0) {
        throw new FlamingoError("INVALID_QUERY", "Provide at least one statement in 'statements'.");
      }
      const result = await env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).superadminExecSql(statements);
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    // Console management actions for signed-in Bouncer users (same-origin)
    if (url.pathname === "/api/console/databases" && request.method === "POST") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to create a database.");
      }
      const body = (await request.json()) as { name?: string; id?: string; template?: string };
      if (!body.name?.trim() && !body.template) {
        throw new FlamingoError("INVALID_QUERY", "Database 'name' is required.");
      }
      const dbMeta = body.template
        ? await createDatabaseFromTemplate(env, await resolveAuthFromBouncerSession(env, bouncerSess.session), {
            template: body.template,
            name: body.name,
            id: body.id,
          })
        : await env.ORG_DO.getByName(doNames.org(bouncerSess.session.tenantId)).createDatabase({
            name: body.name!.trim(),
            id: body.id,
            ownerId: bouncerSess.session.userId,
          });
      return Response.json(dbMeta, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/api-keys" && request.method === "POST") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to issue an API key.");
      }
      const tenantStub = env.ORG_DO.getByName(doNames.org(bouncerSess.session.tenantId));
      const key = await tenantStub.issueApiKey({
        principalId: bouncerSess.session.userId,
        principalType: "user",
        scopes: ["*"],
      });
      return Response.json(key, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/agents" && request.method === "POST") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to register an agent.");
      }
      if (!bouncerSess.session.accessToken) {
        throw new FlamingoError(
          "UNAUTHENTICATED",
          "Missing Bouncer API access token in session.",
          { hint: "Sign out and sign back in with Bouncer to manage Bouncer OAuth clients." },
        );
      }
      const body = (await request.json()) as {
        name?: string;
        kind?: "coding" | "runtime";
        scopes?: string[];
      };
      if (!body.name?.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Agent 'name' is required.");
      }
      const client = await createBouncerAgentClient(
        env,
        url.origin,
        bouncerSess.session.accessToken,
        {
          name: body.name.trim(),
          kind: body.kind ?? "coding",
          scopes: body.scopes ?? ["*"],
          orgId: bouncerSess.session.orgId,
        },
      );
      if (!client.client_secret) {
        throw new FlamingoError(
          "INTERNAL_ERROR",
          "Bouncer created the agent client without returning client_secret.",
        );
      }
      const tokenRes = await mintBouncerAgentToken(env, url.origin, {
        clientId: client.client_id,
        clientSecret: client.client_secret,
        scope: client.scope || undefined,
      });
      const headers = new Headers({ "Cache-Control": "no-store" });
      if (bouncerSess.refreshedCookieHeader) {
        headers.set("Set-Cookie", bouncerSess.refreshedCookieHeader);
      }
      return Response.json(
        {
          agentId: `agt_${client.client_id}`,
          clientId: client.client_id,
          clientSecret: client.client_secret,
          name: client.agent_name ?? client.client_name,
          kind: client.agent_kind ?? (body.kind ?? "coding"),
          scopes: client.scopes,
          orgId: client.org_id,
          accessToken: tokenRes.access_token,
          expiresIn: tokenRes.expires_in,
          resource: tokenRes.resource,
          tokenEndpoint: tokenRes.token_endpoint,
        },
        { status: 201, headers },
      );
    }

    const agentTokenMatch = CONSOLE_AGENT_TOKEN_RE.exec(url.pathname);
    if (agentTokenMatch && request.method === "POST") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to mint agent tokens.");
      }
      const clientId = decodeURIComponent(agentTokenMatch[1]!);
      const body = (await request.json().catch(() => ({}))) as {
        clientSecret?: string;
        rotate?: boolean;
        scope?: string;
      };
      const headers = new Headers({ "Cache-Control": "no-store" });
      if (bouncerSess.refreshedCookieHeader) {
        headers.set("Set-Cookie", bouncerSess.refreshedCookieHeader);
      }
      if (body.clientSecret && !body.rotate) {
        const tok = await mintBouncerAgentToken(env, url.origin, {
          clientId,
          clientSecret: body.clientSecret,
          scope: body.scope,
        });
        return Response.json(
          {
            clientId,
            accessToken: tok.access_token,
            expiresIn: tok.expires_in,
            scope: tok.scope,
            resource: tok.resource,
            tokenEndpoint: tok.token_endpoint,
            rotated: false,
          },
          { headers },
        );
      }
      if (!bouncerSess.session.accessToken) {
        throw new FlamingoError(
          "UNAUTHENTICATED",
          "Missing Bouncer API access token in session.",
          { hint: "Sign out and sign back in with Bouncer to rotate client secrets." },
        );
      }
      const rotated = await rotateAndMintBouncerAgentToken(
        env,
        url.origin,
        bouncerSess.session.accessToken,
        clientId,
        body.scope,
      );
      return Response.json(
        {
          clientId: rotated.client.client_id,
          clientSecret: rotated.client_secret,
          accessToken: rotated.access_token,
          expiresIn: rotated.expires_in,
          scope: rotated.scope,
          resource: rotated.resource,
          tokenEndpoint: rotated.token_endpoint,
          rotated: true,
        },
        { headers },
      );
    }

    const agentDeleteMatch = CONSOLE_AGENT_DELETE_RE.exec(url.pathname);
    if (agentDeleteMatch && request.method === "DELETE") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess || !bouncerSess.session.accessToken) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to revoke agent clients.");
      }
      const clientId = decodeURIComponent(agentDeleteMatch[1]!);
      const bouncer = getBouncerClient(env, url.origin);
      const deleted = await bouncerApi(
        bouncer.deleteClient(bouncerSess.session.accessToken, clientId),
      );
      return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
    }

    // Console Organization management (Bouncer Orgs + instant org switching + coworker invites)
    if (url.pathname === "/api/console/orgs" && request.method === "POST") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess || !bouncerSess.session.accessToken) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to create an organization.");
      }
      const body = (await request.json()) as { name?: string; switchTo?: boolean };
      if (!body.name?.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Organization 'name' is required.");
      }
      const bouncer = getBouncerClient(env, url.origin);
      const created = await bouncerApi(
        bouncer.createOrg(bouncerSess.session.accessToken, { name: body.name.trim() }),
      );
      const headers = new Headers({ "Cache-Control": "no-store" });
      if (body.switchTo !== false && bouncerSess.session.refreshToken) {
        const switched = await switchBouncerOrgSession(
          request,
          env,
          bouncerSess,
          created.id,
        );
        headers.set("Set-Cookie", switched.cookieHeader);
        return Response.json(
          { organization: created, switched: true, orgId: switched.session.tenantId },
          { status: 201, headers },
        );
      }
      return Response.json({ organization: created, switched: false }, { status: 201, headers });
    }

    if (url.pathname === "/api/console/orgs/switch" && request.method === "POST") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to switch organizations.");
      }
      const body = (await request.json()) as { orgId?: string };
      if (!body.orgId?.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Target 'orgId' is required.");
      }
      const switched = await switchBouncerOrgSession(
        request,
        env,
        bouncerSess,
        body.orgId.trim(),
      );
      const headers = new Headers({ "Cache-Control": "no-store" });
      headers.set("Set-Cookie", switched.cookieHeader);
      return Response.json(
        {
          switched: true,
          orgId: switched.session.orgId,
          orgName: switched.session.orgName,
          workspaceId: switched.session.tenantId,
        },
        { headers },
      );
    }

    if (url.pathname === "/api/console/orgs/invitations" && request.method === "POST") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess || !bouncerSess.session.accessToken) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to invite members.");
      }
      if (!bouncerSess.session.orgId) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Your current session is a personal workspace without a shared Bouncer organization.",
          { hint: "Create a shared organization in the Organization tab first, then invite coworkers." },
        );
      }
      const body = (await request.json()) as { email?: string; role?: string };
      if (!body.email?.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Coworker 'email' is required.");
      }
      const bouncer = getBouncerClient(env, url.origin);
      const invite = await bouncerApi(
        bouncer.createOrgInvitation(bouncerSess.session.accessToken, bouncerSess.session.orgId, {
          email: body.email.trim(),
          role_slugs: [body.role?.trim() || "member"],
          send_email: true,
        }),
      );
      const headers = new Headers({ "Cache-Control": "no-store" });
      if (bouncerSess.refreshedCookieHeader) {
        headers.set("Set-Cookie", bouncerSess.refreshedCookieHeader);
      }
      return Response.json(invite, { status: 201, headers });
    }

    const inviteDeleteMatch = CONSOLE_INVITE_DELETE_RE.exec(url.pathname);
    if (inviteDeleteMatch && request.method === "DELETE") {
      const bouncerSess = await readBouncerSession(request, env);
      if (!bouncerSess || !bouncerSess.session.accessToken || !bouncerSess.session.orgId) {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer to revoke invitations.");
      }
      const invitationId = decodeURIComponent(inviteDeleteMatch[1]!);
      const bouncer = getBouncerClient(env, url.origin);
      const revoked = await bouncerApi(
        bouncer.revokeOrgInvitation(
          bouncerSess.session.accessToken,
          bouncerSess.session.orgId,
          invitationId,
        ),
      );
      return Response.json(revoked, { headers: { "Cache-Control": "no-store" } });
    }

    // 0b. Platform Admin Bootstrap (strictly gated on env.PLATFORM_ADMIN_SECRET)
    if (url.pathname === "/_admin/bootstrap" && request.method === "POST") {
      if (!env.PLATFORM_ADMIN_SECRET) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Platform bootstrap is disabled.");
      }
      const provided = request.headers.get("X-Flamingo-Platform-Secret") ?? "";
      if (!(await timingSafeEqualStrings(provided, env.PLATFORM_ADMIN_SECRET))) {
        throw new FlamingoError("UNAUTHENTICATED", "Invalid platform admin secret.");
      }
      const body = (await request.json()) as {
        tenantName?: string;
        ownerName?: string;
        agentName?: string;
        agentScopes?: string[];
        opsLimit?: number;
      };
      const tenantId = createId("tenant");
      const ownerUserId = createId("user");
      const tenantStub = env.ORG_DO.getByName(doNames.org(tenantId));
      await tenantStub.initTenant({
        tenantId,
        name: body.tenantName ?? "Flamingo Tenant",
        opsLimit: body.opsLimit ?? 100_000,
      });
      const userStub = env.USER_DO.getByName(doNames.user(ownerUserId));
      await userStub.upsertUser({ userId: ownerUserId, displayName: body.ownerName ?? "Owner" });
      await userStub.linkTenant(tenantId);
      const memberStub = env.MEMBER_DO.getByName(doNames.member(tenantId, ownerUserId));
      await memberStub.upsertMember({
        tenantId,
        principalId: ownerUserId,
        principalType: "user",
        roles: ["admin", "member"],
        dbGrants: ["*"],
      });
      const ownerKey = await tenantStub.issueApiKey({
        principalId: ownerUserId,
        principalType: "user",
        scopes: ["*"],
      });
      const agent = await tenantStub.registerAgent({
        name: body.agentName ?? "pi-agent",
        kind: "coding",
        scopes: body.agentScopes ?? ["*"],
        roles: ["admin", "agent"],
      });
      return Response.json(
        {
          tenantId,
          ownerUserId,
          ownerApiKey: ownerKey.apiKey,
          agent,
        },
        { status: 201 },
      );
    }

    // 1. Cap'n Web Object-Capability RPC (HTTP batch POST & WebSocket Upgrade)
    if (url.pathname === "/rpc") {
      // Browsers let any site open WebSockets: only same-origin pages may use the session cookie.
      const bouncerSess = isSameOriginRequest(request, url) ? await readBouncerSession(request, env) : null;
      return await newWorkersRpcResponse(
        request,
        new FlamingoRpcRoot(env, url.origin, bouncerSess?.session ?? null),
      );
    }

    // 2. OAuth 2.1 Protected Resource Metadata (RFC 9728 — delegates MCP auth to Bouncer)
    //    and Bouncer origin/PQ metadata (`/.well-known/bouncer.json`)
    if (
      (url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp") &&
      request.method === "GET"
    ) {
      return Response.json(await buildProtectedResourceMetadata(env, url.origin, "/mcp"), {
        headers: { "Cache-Control": "public, max-age=300" },
      });
    }
    if (url.pathname === "/.well-known/bouncer.json" && request.method === "GET") {
      return Response.json(await buildWellKnownBouncerJson(env, url.origin), {
        headers: { "Cache-Control": "public, max-age=300" },
      });
    }

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/oauth/authorize`,
        token_endpoint: `${url.origin}/oauth/token`,
        registration_endpoint: `${url.origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "client_credentials"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
        scopes_supported: [
          "tenant:read",
          "db:manage",
          "rules:read",
          "rules:write",
          "data:read",
          "data:write",
          "assets:write",
          "sessions:write",
          "billing:read",
        ],
      });
    }

    if (url.pathname === "/oauth/register" && request.method === "POST") {
      const body = (await request.json()) as {
        tenant_id?: string;
        client_name?: string;
        redirect_uris?: string[];
        token_endpoint_auth_method?: string;
        grant_types?: string[];
        scope?: string;
      };
      const tenantId = body.tenant_id ?? url.searchParams.get("tenant_id");
      if (!tenantId) {
        throw new FlamingoError("INVALID_QUERY", "tenant_id is required for OAuth client registration.");
      }
      const tenantStub = env.ORG_DO.getByName(doNames.org(tenantId));
      const client = await tenantStub.registerOAuthClient({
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
      const bouncerSess = await readBouncerSession(request, env);
      const tenantId = params.tenant_id || bouncerSess?.session.tenantId;
      const clientId = params.client_id;
      const redirectUri = params.redirect_uri;
      const codeChallenge = params.code_challenge;
      const codeChallengeMethod = params.code_challenge_method ?? "S256";
      const userToken = bearerTokenFrom(request) ?? params.user_token ?? null;

      if (!tenantId || !clientId || !redirectUri || !codeChallenge) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Missing required OAuth 2.1 authorize params (tenant_id, client_id, redirect_uri, code_challenge).",
        );
      }

      const auth =
        !userToken && bouncerSess
          ? await resolveAuthFromBouncerSession(env, bouncerSess.session, {
              tenantId,
              databaseId: params.database_id,
              sessionId: params.session_id,
            })
          : await resolveAuthContext(env, {
              tenantId,
              token: userToken,
              origin: url.origin,
              databaseId: params.database_id,
              sessionId: params.session_id,
            });
      if (!auth.uid) {
        throw new FlamingoError("UNAUTHENTICATED", "User authentication required to approve OAuth consent.");
      }

      const requestedScopes = (params.scope ?? "tenant:read data:read data:write")
        .split(/\s+/)
        .filter(Boolean);
      const tenantStub = env.ORG_DO.getByName(doNames.org(tenantId));
      const { code, expiresIn } = await tenantStub.createAuthorizationCode({
        clientId,
        redirectUri,
        userId: auth.uid,
        codeChallenge,
        codeChallengeMethod,
        scopes: requestedScopes,
        resource: params.resource,
        databaseId: params.database_id,
        sessionId: params.session_id,
      });

      const redirectTarget = new URL(redirectUri);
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
      if (!body.tenant_id) {
        throw new FlamingoError("INVALID_QUERY", "tenant_id is required on /oauth/token.");
      }
      const tenantStub = env.ORG_DO.getByName(doNames.org(body.tenant_id));

      if (body.grant_type === "client_credentials") {
        if (!body.client_id || !body.client_secret) {
          throw new FlamingoError(
            "UNAUTHENTICATED",
            "Expected client_id and client_secret for grant_type='client_credentials'.",
          );
        }
        const tokenRes = await tenantStub.exchangeAgentClientCredentials({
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
        const tokenRes = await tenantStub.exchangeAuthorizationCode({
          code: body.code,
          clientId: body.client_id,
          redirectUri: body.redirect_uri,
          codeVerifier: body.code_verifier,
        });
        return Response.json(tokenRes, { headers: { "Cache-Control": "no-store" } });
      }

      throw new FlamingoError(
        "INVALID_QUERY",
        "Unsupported grant_type. Use 'authorization_code' (with S256 PKCE) or 'client_credentials'.",
      );
    }

    // 3. OAuth 2.1-only MCP Server (Streamable HTTP via createMcpHandler + MCP SDK v2)
    if (url.pathname === "/mcp") {
      return await handleMcpRequest(request, env, ctx);
    }

    // 4. Agent-first Markdown Documentation (/llms.txt & /docs/:slug.md)
    // Browser HTML requests to /docs and /docs/:slug fall through to TanStack Start.
    if (url.pathname === "/llms.txt" && request.method === "GET") {
      return new Response(getEmbeddedDoc("llms"), {
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      });
    }
    const docMatch = DOCS_PATTERN.exec(url);
    if (docMatch && request.method === "GET") {
      const slug = docMatch.pathname.groups.slug ?? "";
      const accept = request.headers.get("Accept") ?? "";
      const wantsRawMarkdown =
        slug.endsWith(".md") ||
        (accept.includes("text/markdown") && !accept.includes("text/html"));
      if (wantsRawMarkdown) {
        return new Response(getEmbeddedDoc(slug), {
          headers: { "Content-Type": "text/markdown; charset=utf-8" },
        });
      }
    }

    // 5. Hosted sites (`flamingo:pages`): shell + sandbox, browser bundles, /npm packages,
    //    outside APIs (`flamingo:apis`) and their OAuth connections, human-entered secrets.
    const siteResponse =
      handleBundleRequest(request, url) ??
      (await handleNpmRequest(request, url)) ??
      (await handleSitePageRequest(request, env, url)) ??
      (await handleApiRequest(request, env, url)) ??
      (await handleSecretRequestPage(request, env, url));
    if (siteResponse) return siteResponse;

    // 7. Single-Step Binary Proxy Upload (< 1 MiB) straight to R2 + DatabaseDO
    const uploadMatch = ASSET_UPLOAD_PATTERN.exec(url);
    if (uploadMatch && request.method === "POST") {
      const tenantId = uploadMatch.pathname.groups.tenantId!;
      const databaseId = uploadMatch.pathname.groups.databaseId!;
      const { auth } = await resolveSiteViewer(env, request, {
        tenantId,
        databaseId,
        sessionId: request.headers.get("X-Flamingo-Session") ?? undefined,
      });
      if (auth.principalType === "anonymous") {
        throw new FlamingoError("UNAUTHENTICATED", "Sign in (or send a bearer token) to upload files.");
      }
      if (!hasScope(auth, "assets:write")) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'assets:write' scope.", {
          details: { requiredScope: "assets:write" },
        });
      }

      const contentLengthHeader = request.headers.get("Content-Length");
      if (contentLengthHeader && Number(contentLengthHeader) >= MAX_PROXY_ASSET_BYTES) {
        throw new FlamingoError(
          "ASSET_TOO_LARGE",
          "Proxy upload endpoint is limited to files < 1 MiB. Use createAssetIntent for presigned R2 PUT.",
        );
      }

      const buf = await request.arrayBuffer();
      if (buf.byteLength >= MAX_PROXY_ASSET_BYTES) {
        throw new FlamingoError(
          "ASSET_TOO_LARGE",
          "Proxy upload endpoint is limited to files < 1 MiB. Use createAssetIntent for presigned R2 PUT.",
        );
      }

      const bytes = new Uint8Array(buf);
      const filename = url.searchParams.get("filename") || "upload.bin";
      const mimeType = request.headers.get("Content-Type") || "application/octet-stream";
      const assetId = createId("asset");
      const objectKey = buildAssetObjectKey(tenantId, databaseId, assetId);
      const sha256 = await sha256Hex(bytes);

      await env.ASSETS_BUCKET.put(objectKey, bytes, {
        httpMetadata: { contentType: mimeType },
      });

      const dbStub = env.DATABASE_DO.getByName(doNames.database(tenantId, databaseId));
      try {
        const staged = await dbStub.registerVerifiedProxyAsset(auth, {
          assetId,
          objectKey,
          filename,
          mimeType,
          sizeBytes: bytes.byteLength,
          sha256,
        });
        return Response.json(staged, { status: 201 });
      } catch (err) {
        // Not registered, so asset GC would never find it: remove the object now.
        await env.ASSETS_BUCKET.delete(objectKey);
        throw err;
      }
    }

    // 8. Hibernating WebSocket LiveQuery Upgrade -> DatabaseDO
    const rtMatch = REALTIME_PATTERN.exec(url);
    if (rtMatch) {
      const tenantId = rtMatch.pathname.groups.tenantId!;
      const databaseId = rtMatch.pathname.groups.databaseId!;
      const rtToken = bearerTokenFrom(request) ?? url.searchParams.get("token");
      const rtSessionId =
        request.headers.get("X-Flamingo-Session") ??
        url.searchParams.get("sessionId") ??
        undefined;
      // Browsers let any site open WebSockets: only same-origin pages may use the session cookie.
      const auth = rtToken
        ? await resolveAuthContext(env, {
            tenantId,
            databaseId,
            token: rtToken,
            origin: url.origin,
            sessionId: rtSessionId,
            allowAnonymous: true,
          })
        : await siteViewerAuth(
            env,
            isSameOriginRequest(request, url) ? ((await readBouncerSession(request, env))?.session ?? null) : null,
            { tenantId, databaseId, sessionId: rtSessionId },
          );

      const dbStub = env.DATABASE_DO.getByName(doNames.database(tenantId, databaseId));
      const headers = new Headers(request.headers);
      headers.set("X-Flamingo-PreAuth", JSON.stringify(auth));
      return await dbStub.fetch(new Request(request.url, { method: request.method, headers }));
    }

    // Return canonical JSON 404 for unknown API/v1 routes; let UI routes & /_serverFn/* fall through to TanStack Start
    if (
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/v1/") ||
      url.pathname.startsWith("/_admin/")
    ) {
      return Response.json(
        new FlamingoError("NOT_FOUND", `Route '${request.method} ${url.pathname}' not found.`, {
          hint: "Read GET /llms.txt for Flamingo endpoints (/rpc, /mcp, /sites/:tnt/:db/*).",
        }).toEnvelope(),
        { status: 404 },
      );
    }

    return null;
  } catch (err) {
    return jsonError(err);
  }
}

async function readOAuthParams(request: Request): Promise<Record<string, string | undefined>> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (ct.includes("application/json")) {
    const raw = (await request.json()) as Record<string, unknown>;
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  const text = await request.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

/**
 * Require a superadmin (a `BOUNCER_ADMINS` user), authenticated by a Bouncer user ID token or
 * access token (`Authorization: Bearer`, e.g. from the device-authorization grant) or by a Bouncer
 * browser session. Returns the caller's id.
 */
async function requireSuperadmin(request: Request, env: Env, origin: string): Promise<{ userId: string }> {
  const bearer = bearerTokenFrom(request);
  if (bearer) {
    // Bouncer puts `admin_hash` in ID tokens, and in access tokens only for some grants.
    const claims = isAccessTokenJwt(bearer)
      ? await verifyBouncerAccessToken(env, bearer, `${origin}/mcp`)
      : await verifyBouncerIdToken(env, bearer, origin);
    const isUser = claims.actor_type !== "agent";
    if (isUser && (await isBouncerSuperadmin(env, { adminHash: claims.admin_hash as string | undefined, issuer: claims.iss }, origin))) {
      return { userId: claims.sub };
    }
    throw new FlamingoError("FORBIDDEN_SCOPE", "The superadmin API is restricted to Flamingo superadmins.");
  }
  const bouncerSess = await readBouncerSession(request, env);
  if (!bouncerSess) {
    throw new FlamingoError("UNAUTHENTICATED", "Sign in with Bouncer (or send a Bouncer access token) to use the superadmin API.");
  }
  if (!(await isBouncerSuperadmin(env, bouncerSess.session, origin))) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "The superadmin API is restricted to Flamingo superadmins.");
  }
  return { userId: bouncerSess.session.userId };
}
