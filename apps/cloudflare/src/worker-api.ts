import { newWorkersRpcResponse } from "capnweb";
import { RPC_SESSION_OPTIONS } from "./rpc-errors.ts";
import { BINDING_SOCKET_HEADER, PRE_AUTH_HEADER } from "./realtime-headers.ts";
import {
  createId,
  DatabaseSurfaceSchema,
  THREAD_HEADER,
  doNames,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  InboxNotifySchema,
  toFlamingoError,
  hasScope,
  MAX_PROXY_ASSET_BYTES,
  OrgThemeInputSchema,
  resolveOrgTheme,
  type InboxEventKind,
  type InboxFilter,
  type LogLevel,
  type LogSource,
  type OrgThemeInput,
  type OrgThemeRecord,
  type OrgOverview,
} from "@flamingo/protocol";
import { ObjectBodySizeError, sha256Hex, timingSafeEqualStrings, type StoredObjectInfo } from "@flamingo/core";
import { assetStore } from "./asset-store.ts";
import { sha256WhilePassing } from "./stream-digest.ts";
import { serveStoredObject } from "./object-response.ts";
import type { Env } from "./env.ts";
import { bearerTokenFrom, isSameOriginRequest, jsonError } from "./http.ts";
import {
  assertOrgAdmin,
  auditActorFromSession,
  isBouncerAccessToken,
  resolveAuthContext,
  resolveAuthFromBouncerSession,
  threadAuth,
} from "./auth.ts";
import {
  createBouncerAgentClient,
  createBouncerOrg,
  createBouncerOrgAsApp,
  createBouncerOrgInvitation,
  deleteBouncerAgentClient,
  deleteBouncerOrgAsApp,
  getBouncerIssuerUrl,
  handleBouncerRequest,
  isBouncerAppAdmin,
  listAllBouncerOrgs,
  listBouncerOrgMembersAsApp,
  mintBouncerAgentToken,
  provisionBouncerTemporaryAccount,
  readBouncerSession,
  revokeBouncerOrgInvitation,
  rotateAndMintBouncerAgentToken,
  updateBouncerOrg,
  updateBouncerOrgAsApp,
  verifyBouncerAccessToken,
  verifyBouncerIdToken,
  type BouncerOrgCreateInput,
  type BouncerOrgUpdateInput,
  type FlamingoSession,
} from "./bouncer.ts";
import { FlamingoRpcRoot } from "./rpc-gateway.ts";
import { createDatabase, setDatabaseTemplate } from "./templates.ts";
import { handleTemplateUsePage } from "./template-use-page.ts";
import { handleMcpRequest } from "./mcp-handler.ts";
import { handleCommandApiRequest } from "./command-api.ts";
import { cloneDatabase } from "./copies.ts";
import { getEmbeddedDoc } from "./docs-bundle.ts";
import { handleApiRequest } from "./sites/apis.ts";
import { handleBundleRequest } from "./sites/bundles.ts";
import { handleFontsRequest } from "./sites/fonts.ts";
import { handleNpmRequest } from "./sites/npm.ts";
import { handleSitePageRequest } from "./sites/pages.ts";
import { renderOrServeSitePreview } from "./sites/site-preview.ts";
import { handleExtensionSandboxRequest } from "./sites/extensions.ts";
import {
  installExtensionFromSource,
  installExtensionFromTarball,
  listEffectiveExtensions,
  listOrgExtensions,
  parseFeaturedExtensions,
} from "./extensions.ts";
import { SANDBOX_RESOURCE_HEADERS } from "./sites/security.ts";
import { handleSecretRequestPage } from "./sites/secret-requests.ts";
import {
  ASSET_DOWNLOAD_PATH_PREFIX,
  ASSET_UPLOAD_PATH_PREFIX,
  ASSET_PART_PATH_PREFIX,
  ASSET_MULTIPART_PATH_PREFIX,
  readAssetPartToken,
  readAssetMultipartToken,
  notAwaitingUploadError,
  partSizeError,
  bodySizeError,
  storageFailedError,
  readAssetDownloadToken,
  readAssetUploadToken,
} from "./asset-urls.ts";
import { sitePreviewCookieFrom } from "./sites/preview-token.ts";
import { SITE_REQUEST_HEADER } from "./sites/shell-config.ts";
import { resolveSitePreviewCookie, resolveSiteViewer, siteViewerAuth } from "./sites/viewer.ts";

const REALTIME_PATTERN = new URLPattern({
  pathname: "/v1/orgs/:orgId/dbs/:databaseId/realtime",
});
const DB_EXTENSIONS_PATTERN = new URLPattern({
  pathname: "/v1/orgs/:orgId/dbs/:databaseId/extensions",
});
const ORG_EXTENSIONS_PATTERN = new URLPattern({
  pathname: "/v1/orgs/:orgId/extensions",
});
const ASSET_UPLOAD_PATTERN = new URLPattern({
  pathname: "/v1/orgs/:orgId/dbs/:databaseId/assets/upload",
});
const DOCS_PATTERN = new URLPattern({ pathname: "/docs/:slug" });

const CONSOLE_AGENT_TOKEN_RE = /^\/api\/console\/agents\/([^/]+)\/token$/;
const CONSOLE_AGENT_DELETE_RE = /^\/api\/console\/agents\/([^/]+)$/;
const CONSOLE_ORG_RE = /^\/api\/console\/orgs\/([^/]+)$/;
const CONSOLE_INVITE_DELETE_RE = /^\/api\/console\/orgs\/invitations\/([^/]+)$/;
const SUPERADMIN_BOUNCER_ORG_RE = /^\/v1\/superadmin\/bouncer\/orgs\/([^/]+)$/;
const SUPERADMIN_BOUNCER_ORG_MEMBERS_RE = /^\/v1\/superadmin\/bouncer\/orgs\/([^/]+)\/members$/;
const CONSOLE_FOLDER_RE = /^\/api\/console\/folders\/([^/]+)$/;
const CONSOLE_DATABASE_RE = /^\/api\/console\/databases\/([^/]+)$/;
const CONSOLE_DATABASE_FOLDER_RE = /^\/api\/console\/databases\/([^/]+)\/folder$/;
const CONSOLE_DATABASE_CLONE_RE = /^\/api\/console\/databases\/([^/]+)\/clone$/;
const CONSOLE_DATABASE_STAR_RE = /^\/api\/console\/databases\/([^/]+)\/star$/;
const CONSOLE_DATABASE_MUTE_RE = /^\/api\/console\/databases\/([^/]+)\/mute$/;
const CONSOLE_DATABASE_OPEN_RE = /^\/api\/console\/databases\/([^/]+)\/open$/;
const CONSOLE_DATABASE_AUDIT_RE = /^\/api\/console\/databases\/([^/]+)\/audit-log$/;
const CONSOLE_DATABASE_LOGS_RE = /^\/api\/console\/databases\/([^/]+)\/logs(\/watch)?$/;
const CONSOLE_DATABASE_SITE_PREVIEW_RE = /^\/api\/console\/databases\/([^/]+)\/site-preview$/;


/**
 * Handles all native Flamingo backend/protocol/site/auth/MCP/RPC routes directly
 * at the Worker edge without React SSR overhead.
 * Returns `null` for browser UI routes (e.g. `GET /`, `GET /oauth/authorize`,
 * TanStack Start `/_serverFn/*`, and static assets) so `src/server.ts` delegates them
 * to TanStack Start.
 */
/** `?minLevel=warn&source=page,api` as a log filter (validated by the database). */
function logFilterFromSearch(params: URLSearchParams): { minLevel?: LogLevel; sources?: LogSource[] } {
  const source = params.get("source");
  return {
    ...(params.get("minLevel") ? { minLevel: params.get("minLevel") as LogLevel } : {}),
    ...(source ? { sources: source.split(",").filter(Boolean) as LogSource[] } : {}),
  };
}


export async function handleWorkerApiRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  try {
    const url = new URL(request.url);

    // 0a. Bouncer: /.well-known/bouncer.json, RFC 9728 metadata for /mcp, and /auth/login,
    //     /auth/callback, /auth/logout, /auth/session, /auth/switch-org.
    const bouncerResponse = await handleBouncerRequest(request, env);
    if (bouncerResponse) return bouncerResponse;

    if (url.pathname === "/auth/temporary") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
      }
      const rawText = (await request.text()).trim();
      let body: Record<string, unknown> = {};
      if (rawText) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          throw new FlamingoError("INVALID_QUERY", "Request body for POST /auth/temporary must be a JSON object (or empty).");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new FlamingoError("INVALID_QUERY", "Request body for POST /auth/temporary must be a JSON object.");
        }
        body = parsed as Record<string, unknown>;
      }
      const workspaceName =
        typeof body.workspace_name === "string"
          ? body.workspace_name.trim() || undefined
          : typeof body.workspaceName === "string"
            ? body.workspaceName.trim() || undefined
            : undefined;
      const agentName =
        typeof body.agent_name === "string"
          ? body.agent_name.trim() || undefined
          : typeof body.agentName === "string"
            ? body.agentName.trim() || undefined
            : undefined;
      const provisioned = await provisionBouncerTemporaryAccount(env, url.origin, request, {
        ...(workspaceName ? { workspaceName } : {}),
        ...(agentName ? { agentName } : {}),
      });
      return Response.json(
        {
          access_token: provisioned.accessToken,
          token_type: provisioned.tokenType,
          expires_in: provisioned.expiresIn,
          expires_at: provisioned.expiresAt,
          claim_url: provisioned.claimUrl,
          org_id: provisioned.orgId,
          temporary: true,
          next: `Use 'Authorization: Bearer ${provisioned.accessToken}' with POST ${url.origin}/v1/commands/<command> (discover commands at GET ${url.origin}/v1/commands). Share claim_url with a human to keep this workspace permanently.`,
        },
        { status: 201, headers: { "Cache-Control": "no-store" } },
      );
    }

    if (url.pathname === "/auth/me" && request.method === "GET") {
      const bearer = bearerTokenFrom(request);
      if (bearer) {
        const auth = await resolveAuthContext(env, {
          orgId: url.searchParams.get("org_id") ?? undefined,
          token: bearer,
          origin: url.origin,
        });
        const orgStub = env.ORG_DO.getByName(doNames.org(auth.orgId));
        const overview = await orgStub.getOverview();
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
              ...(auth.temporary
                ? {
                    temporary: true,
                    temporaryExpiresAt:
                      auth.temporaryExpiresAt !== undefined && auth.temporaryExpiresAt !== null
                        ? new Date(auth.temporaryExpiresAt).toISOString()
                        : null,
                  }
                : {}),
            },
            org: overview,
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      const { session, setCookie } = await readBouncerSession(request, env, { refresh: true });
      const headers = new Headers({ "Cache-Control": "no-store" });
      for (const cookie of setCookie) headers.append("Set-Cookie", cookie);
      if (!session) {
        return Response.json({ authenticated: false, loginUrl: `${url.origin}/auth/login` }, { headers });
      }
      const overview = await env.ORG_DO.getByName(doNames.org(session.orgId)).getOverview();
      return Response.json(
        {
          authenticated: true,
          authMethod: "bouncer_session",
          user: {
            id: session.userId,
            bouncerSub: session.bouncerSub,
            issuer: session.issuer,
            name: session.name,
            username: session.username,
            roles: session.roles,
            permissions: session.permissions,
            bouncerOrgId: session.bouncerOrgId,
            orgName: session.orgName,
            superadmin: session.appAdmin,
            sessionId: session.sessionId,
            impersonating: session.impersonating,
            ...(session.temporary
              ? {
                  temporary: true,
                  temporaryExpiresAt:
                    session.temporaryExpiresAt !== null
                      ? new Date(session.temporaryExpiresAt * 1000).toISOString()
                      : null,
                }
              : {}),
          },
          org: overview,
        },
        { headers },
      );
    }

    // One-click "use this template" links (e.g. from the docs): sign in, confirm, create, open the inspector.
    const templateUse = await handleTemplateUsePage(request, env, url);
    if (templateUse) return templateUse;

    // Superadmin API: Bouncer superadmins (`app_role === "admin"`), across every organization.
    if (url.pathname === "/v1/superadmin/bouncer/orgs" && request.method === "GET") {
      await requireSuperadmin(request, env, url.origin);
      const orgs = await listAllBouncerOrgs(env, url.origin);
      return Response.json({ orgs }, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/v1/superadmin/bouncer/orgs" && request.method === "POST") {
      await requireSuperadmin(request, env, url.origin);
      const input = parseBouncerOrgCreateInput(await request.json().catch(() => null));
      const organization = await createBouncerOrgAsApp(env, url.origin, input);
      return Response.json({ organization }, { status: 201, headers: { "Cache-Control": "no-store" } });
    }
    const superadminBouncerOrgMembersMatch = SUPERADMIN_BOUNCER_ORG_MEMBERS_RE.exec(url.pathname);
    if (superadminBouncerOrgMembersMatch && request.method === "GET") {
      await requireSuperadmin(request, env, url.origin);
      const orgId = decodeURIComponent(superadminBouncerOrgMembersMatch[1]!);
      const result = await listBouncerOrgMembersAsApp(env, url.origin, orgId);
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }
    const superadminBouncerOrgMatch = SUPERADMIN_BOUNCER_ORG_RE.exec(url.pathname);
    if (superadminBouncerOrgMatch && request.method === "PATCH") {
      await requireSuperadmin(request, env, url.origin);
      const orgId = decodeURIComponent(superadminBouncerOrgMatch[1]!);
      const patch = parseBouncerOrgUpdateInput(await request.json().catch(() => null));
      const organization = await updateBouncerOrgAsApp(env, url.origin, orgId, patch);
      return Response.json({ organization }, { headers: { "Cache-Control": "no-store" } });
    }
    if (superadminBouncerOrgMatch && request.method === "DELETE") {
      await requireSuperadmin(request, env, url.origin);
      const orgId = decodeURIComponent(superadminBouncerOrgMatch[1]!);
      const deleted = await deleteBouncerOrgAsApp(env, url.origin, orgId);
      return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
    }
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
    const superadminRewriteMatch = /^\/v1\/superadmin\/orgs\/([^/]+)\/databases\/([^/]+)\/rewrite-plaintext$/.exec(url.pathname);
    if (url.pathname === "/v1/superadmin/me" && request.method === "GET") {
      const { userId } = await requireSuperadmin(request, env, url.origin);
      return Response.json(
        { superadmin: true, userId },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (url.pathname === "/v1/superadmin/databases" && request.method === "GET") {
      await requireSuperadmin(request, env, url.origin);
      const extraOrgIds = (url.searchParams.get("orgIds") ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      const bouncerOrgs = extraOrgIds.length > 0 && url.searchParams.get("onlyOrgIds") === "true"
        ? []
        : await listAllBouncerOrgs(env, url.origin);
      const seen = new Set<string>();
      const targets: Array<{ orgId: string; bouncerOrgId: string | null; name: string | null; slug: string | null }> = [];
      for (const org of bouncerOrgs) {
        if (seen.has(org.flamingoOrgId)) continue;
        seen.add(org.flamingoOrgId);
        targets.push({ orgId: org.flamingoOrgId, bouncerOrgId: org.id, name: org.name, slug: org.slug });
      }
      for (const orgId of extraOrgIds) {
        if (seen.has(orgId)) continue;
        seen.add(orgId);
        targets.push({ orgId, bouncerOrgId: null, name: null, slug: null });
      }
      const orgs: Array<{
        orgId: string;
        bouncerOrgId: string | null;
        name: string | null;
        slug: string | null;
        databases: OrgOverview["databases"];
        error?: string;
      }> = [];
      const databases: Array<
        OrgOverview["databases"][number] & { orgId: string; orgName: string | null; bouncerOrgId: string | null }
      > = [];
      for (let i = 0; i < targets.length; i += 10) {
        const chunk = targets.slice(i, i + 10);
        const settled = await Promise.all(
          chunk.map(async (target) => {
            try {
              const overview = (await env.ORG_DO.getByName(doNames.org(target.orgId)).getOverview()) as OrgOverview;
              return { ...target, name: target.name ?? overview.name, databases: overview.databases };
            } catch (err) {
              const fe = toFlamingoError(err);
              if (fe.code === "NOT_FOUND") {
                return { ...target, databases: [] as OrgOverview["databases"] };
              }
              return { ...target, databases: [] as OrgOverview["databases"], error: fe.message };
            }
          }),
        );
        for (const entry of settled) {
          orgs.push(entry);
          for (const db of entry.databases) {
            databases.push({ ...db, orgId: entry.orgId, orgName: entry.name, bouncerOrgId: entry.bouncerOrgId });
          }
        }
      }
      return Response.json({ orgs, databases }, { headers: { "Cache-Control": "no-store" } });
    }
    if (superadminDbsMatch && request.method === "GET") {
      await requireSuperadmin(request, env, url.origin);
      const orgId = decodeURIComponent(superadminDbsMatch[1]!);
      const { databases } = (await env.ORG_DO.getByName(doNames.org(orgId)).getOverview()) as OrgOverview;
      return Response.json({ orgId, databases }, { headers: { "Cache-Control": "no-store" } });
    }
    if (superadminRewriteMatch && request.method === "POST") {
      await requireSuperadmin(request, env, url.origin);
      const orgId = decodeURIComponent(superadminRewriteMatch[1]!);
      const databaseId = decodeURIComponent(superadminRewriteMatch[2]!);
      const body = (await request.json().catch(() => ({}))) as { maxRows?: number; maxIndexBatches?: number };
      const result = await env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).superadminRewritePlaintext({
        ...(typeof body?.maxRows === "number" ? { maxRows: body.maxRows } : {}),
        ...(typeof body?.maxIndexBatches === "number" ? { maxIndexBatches: body.maxIndexBatches } : {}),
      });
      return Response.json({ orgId, databaseId, ...result }, { headers: { "Cache-Control": "no-store" } });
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

    // Console management actions for signed-in Bouncer users: only from Flamingo's own pages.
    if (url.pathname.startsWith("/api/console/") && request.method !== "GET" && !isSameOriginRequest(request, url)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Console actions are only accepted from Flamingo's own pages.");
    }
    if (url.pathname === "/api/console/databases" && request.method === "POST") {
      const session = await requireApiSession(request, env, "create a database");
      const body = (await request.json()) as {
        name?: string;
        id?: string;
        template?: string;
        folderId?: string | null;
      };
      const dbMeta = await createDatabase(
        env,
        await resolveAuthFromBouncerSession(env, session),
        {
          name: body.name,
          id: body.id,
          template: body.template,
          folderId: body.folderId,
        },
        "console",
      );
      return Response.json(dbMeta, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    const dbSitePreviewMatch = CONSOLE_DATABASE_SITE_PREVIEW_RE.exec(url.pathname);
    if (dbSitePreviewMatch && request.method === "GET") {
      if (request.headers.get("Sec-Fetch-Site") === "cross-site" || !isSameOriginRequest(request, url)) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Site previews are only served to Flamingo's own pages.");
      }
      const session = await requireApiSession(request, env, "view a database site preview");
      const databaseId = decodeURIComponent(dbSitePreviewMatch[1]!);
      const auth = await resolveAuthFromBouncerSession(env, session, {
        orgId: session.orgId,
        databaseId,
      });
      return renderOrServeSitePreview({
        env,
        origin: url.origin,
        auth,
        databaseId,
        ifNoneMatch: request.headers.get("If-None-Match"),
        forceRefresh: url.searchParams.get("refresh") === "1",
      });
    }

    const dbRenameMatch = CONSOLE_DATABASE_RE.exec(url.pathname);
    if (dbRenameMatch && request.method === "PATCH") {
      const session = await requireApiSession(request, env, "rename a database");
      const databaseId = decodeURIComponent(dbRenameMatch[1]!);
      const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
      if (!body || typeof body.name !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Database 'name' is required.");
      }
      const updated = await env.ORG_DO.getByName(doNames.org(session.orgId)).renameDatabase({
        databaseId,
        name: body.name,
        actor: auditActorFromSession(session),
      });
      return Response.json(updated, { headers: { "Cache-Control": "no-store" } });
    }

    const dbCloneMatch = CONSOLE_DATABASE_CLONE_RE.exec(url.pathname);
    if (dbCloneMatch && request.method === "POST") {
      const session = await requireApiSession(request, env, "clone a database");
      const databaseId = decodeURIComponent(dbCloneMatch[1]!);
      const body = ((await request.json().catch(() => null)) ?? {}) as { name?: string; id?: string; folderId?: string | null };
      const cloned = await cloneDatabase(
        env,
        await resolveAuthFromBouncerSession(env, session, { databaseId }),
        { databaseId, name: body.name, id: body.id, folderId: body.folderId },
        "console",
      );
      return Response.json(cloned, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    const dbFolderMatch = CONSOLE_DATABASE_FOLDER_RE.exec(url.pathname);
    if (dbFolderMatch && request.method === "PATCH") {
      const session = await requireApiSession(request, env, "move a database");
      const databaseId = decodeURIComponent(dbFolderMatch[1]!);
      const body = (await request.json().catch(() => null)) as { folderId?: string | null } | null;
      if (body === null || !("folderId" in body)) {
        throw new FlamingoError("INVALID_QUERY", "Request body must be JSON with a 'folderId' string or null.");
      }
      if (body.folderId !== null && typeof body.folderId !== "string") {
        throw new FlamingoError("INVALID_QUERY", "'folderId' must be a string or null.");
      }
      const updated = await env.ORG_DO.getByName(doNames.org(session.orgId)).moveDatabase({
        databaseId,
        folderId: body.folderId,
        actor: auditActorFromSession(session),
      });
      return Response.json(updated, { headers: { "Cache-Control": "no-store" } });
    }

    const dbStarMatch = CONSOLE_DATABASE_STAR_RE.exec(url.pathname);
    if (dbStarMatch && request.method === "POST") {
      const session = await requireApiSession(request, env, "star a database");
      const databaseId = decodeURIComponent(dbStarMatch[1]!);
      const body = (await request.json().catch(() => null)) as { starred?: unknown } | null;
      if (!body || typeof body.starred !== "boolean") {
        throw new FlamingoError("INVALID_QUERY", "Request body must include boolean 'starred'.");
      }
      const state = await env.MEMBER_DO.getByName(
        doNames.member(session.orgId, session.userId),
      ).setDatabaseStarred(databaseId, body.starred);
      return Response.json(state, { headers: { "Cache-Control": "no-store" } });
    }

    const dbMuteMatch = CONSOLE_DATABASE_MUTE_RE.exec(url.pathname);
    if (dbMuteMatch && request.method === "POST") {
      const session = await requireApiSession(request, env, "mute database notifications");
      const databaseId = decodeURIComponent(dbMuteMatch[1]!);
      const body = (await request.json().catch(() => null)) as { muted?: unknown } | null;
      if (!body || typeof body.muted !== "boolean") {
        throw new FlamingoError("INVALID_QUERY", "Request body must include boolean 'muted'.");
      }
      const state = await env.MEMBER_DO.getByName(
        doNames.member(session.orgId, session.userId),
      ).setDatabaseMuted(databaseId, body.muted);
      return Response.json(state, { headers: { "Cache-Control": "no-store" } });
    }

    const dbOpenMatch = CONSOLE_DATABASE_OPEN_RE.exec(url.pathname);
    if (dbOpenMatch && request.method === "POST") {
      const session = await requireApiSession(request, env, "record database open");
      const databaseId = decodeURIComponent(dbOpenMatch[1]!);
      const body = ((await request.json().catch(() => null)) ?? {}) as { surface?: unknown };
      const parsedSurface = DatabaseSurfaceSchema.safeParse(body.surface ?? "inspector");
      if (!parsedSurface.success) {
        throw new FlamingoError("INVALID_QUERY", "'surface' must be 'inspector' or 'site'.");
      }
      if (session.impersonating) {
        return Response.json({ skipped: true }, { headers: { "Cache-Control": "no-store" } });
      }
      const state = await env.MEMBER_DO.getByName(
        doNames.member(session.orgId, session.userId),
      ).recordDatabaseOpen({ databaseId, surface: parsedSurface.data });
      return Response.json(state, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/inbox" && request.method === "GET") {
      const session = await requireApiSession(request, env, "view inbox");
      const limitParam = url.searchParams.get("limit");
      const beforeSeqParam = url.searchParams.get("beforeSeq");
      const filterParam = url.searchParams.get("filter") as InboxFilter | null;
      const kindParam = url.searchParams.get("kind") as InboxEventKind | null;
      const result = await env.MEMBER_DO.getByName(
        doNames.member(session.orgId, session.userId),
      ).queryInbox({
        ...(filterParam ? { filter: filterParam } : {}),
        ...(url.searchParams.get("databaseId") ? { databaseId: url.searchParams.get("databaseId")! } : {}),
        ...(kindParam ? { kind: kindParam } : {}),
        ...(beforeSeqParam ? { beforeSeq: Number(beforeSeqParam) } : {}),
        ...(limitParam ? { limit: Number(limitParam) } : {}),
      });
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/inbox/watch" && request.method === "GET") {
      const session = await requireApiSession(request, env, "watch inbox");
      const afterSeqParam = url.searchParams.get("afterSeq");
      const timeoutParam = url.searchParams.get("timeoutMs");
      const maxEventsParam = url.searchParams.get("maxEvents");
      const result = await env.MEMBER_DO.getByName(
        doNames.member(session.orgId, session.userId),
      ).watchInbox({
        ...(afterSeqParam !== null ? { afterSeq: Number(afterSeqParam) } : {}),
        ...(url.searchParams.get("databaseId") ? { databaseId: url.searchParams.get("databaseId")! } : {}),
        unreadOnly: url.searchParams.get("unreadOnly") === "1" || url.searchParams.get("unreadOnly") === "true",
        ...(timeoutParam !== null ? { timeoutMs: Number(timeoutParam) } : {}),
        ...(maxEventsParam !== null ? { maxEvents: Number(maxEventsParam) } : {}),
      });
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/inbox/read" && request.method === "POST") {
      const session = await requireApiSession(request, env, "mark inbox read");
      const body = ((await request.json().catch(() => null)) ?? {}) as {
        eventId?: string;
        upToSeq?: number;
        all?: boolean;
        unread?: boolean;
        databaseId?: string;
      };
      const databaseId = typeof body.databaseId === "string" ? body.databaseId.trim() : "";
      const result = await env.MEMBER_DO.getByName(
        doNames.member(session.orgId, session.userId),
      ).markInboxRead({
        ...(typeof body.eventId === "string" ? { eventId: body.eventId } : {}),
        ...(typeof body.upToSeq === "number" ? { upToSeq: body.upToSeq } : {}),
        ...(body.all === true ? { all: true } : {}),
        ...(body.unread === true ? { unread: true } : {}),
        ...(databaseId ? { databaseId } : {}),
      });
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/inbox/archive" && request.method === "POST") {
      const session = await requireApiSession(request, env, "archive inbox events");
      const body = ((await request.json().catch(() => null)) ?? {}) as {
        eventId?: string;
        archived?: boolean;
        allRead?: boolean;
        databaseId?: string;
      };
      const databaseId = typeof body.databaseId === "string" ? body.databaseId.trim() : "";
      const result = await env.MEMBER_DO.getByName(
        doNames.member(session.orgId, session.userId),
      ).archiveInbox({
        ...(typeof body.eventId === "string" ? { eventId: body.eventId } : {}),
        ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
        ...(body.allRead === true ? { allRead: true } : {}),
        ...(databaseId ? { databaseId } : {}),
      });
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/inbox/events" && request.method === "POST") {
      const session = await requireApiSession(request, env, "send inbox event");
      const raw = await request.json().catch(() => null);
      const parsed = InboxNotifySchema.safeParse(raw);
      if (!parsed.success) {
        throw new FlamingoError("INVALID_QUERY", "Invalid inbox notification payload.");
      }
      const input = parsed.data;
      const targetUserId = input.recipientUserId ?? session.userId;
      if (targetUserId !== session.userId) {
        const auth = await resolveAuthFromBouncerSession(env, session);
        await assertOrgAdmin(env, auth, "send inbox notifications to other organization members");
      }
      const dbMeta = input.databaseId
        ? await env.ORG_DO.getByName(doNames.org(session.orgId)).getDatabaseMeta(input.databaseId).catch(() => null)
        : null;
      const event = await env.MEMBER_DO.getByName(
        doNames.member(session.orgId, targetUserId),
      ).appendInboxEvent({
        kind: "notification",
        databaseId: input.databaseId ?? null,
        databaseName: dbMeta?.name ?? null,
        title: input.title,
        body: input.body ?? null,
        href:
          input.href ??
          (input.databaseId ? `/databases/${encodeURIComponent(input.databaseId)}` : null),
        actor: auditActorFromSession(session),
        dedupeKey: input.dedupeKey ?? null,
        markRead: false,
      });
      return Response.json(event, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    const dbLogsMatch = CONSOLE_DATABASE_LOGS_RE.exec(url.pathname);
    if (dbLogsMatch && request.method === "GET") {
      const session = await requireApiSession(request, env, "read database logs");
      const databaseId = decodeURIComponent(dbLogsMatch[1]!);
      const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
      const db = env.DATABASE_DO.getByName(doNames.database(session.orgId, databaseId));
      const filter = logFilterFromSearch(url.searchParams);
      const number = (name: string) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : undefined);
      const result =
        dbLogsMatch[2] === "/watch"
          ? await db.watchLogs(auth, { ...filter, afterSeq: number("afterSeq"), timeoutMs: number("timeoutMs") })
          : await db.queryLogs(auth, {
              ...filter,
              search: url.searchParams.get("search") || undefined,
              beforeSeq: number("beforeSeq"),
              limit: number("limit"),
            });
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    const dbAuditMatch = CONSOLE_DATABASE_AUDIT_RE.exec(url.pathname);
    if (dbAuditMatch && request.method === "GET") {
      const session = await requireApiSession(request, env, "view database audit log");
      const databaseId = decodeURIComponent(dbAuditMatch[1]!);
      const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
      const limitParam = url.searchParams.get("limit");
      const result = await env.DATABASE_DO.getByName(
        doNames.database(session.orgId, databaseId),
      ).queryAuditLog(auth, {
        ...(url.searchParams.get("action") ? { action: url.searchParams.get("action") as never } : {}),
        ...(url.searchParams.get("resourceType")
          ? { resourceType: url.searchParams.get("resourceType") as never }
          : {}),
        ...(url.searchParams.get("resourceId") ? { resourceId: url.searchParams.get("resourceId")! } : {}),
        ...(url.searchParams.get("actorId") ? { actorId: url.searchParams.get("actorId")! } : {}),
        ...(limitParam ? { limit: Number(limitParam) } : {}),
        ...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
      });
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/audit-log" && request.method === "GET") {
      const session = await requireApiSession(request, env, "view organization audit log");
      const limitParam = url.searchParams.get("limit");
      const result = await env.ORG_DO.getByName(doNames.org(session.orgId)).queryAuditLog({
        ...(url.searchParams.get("action") ? { action: url.searchParams.get("action") as never } : {}),
        ...(url.searchParams.get("resourceType")
          ? { resourceType: url.searchParams.get("resourceType") as never }
          : {}),
        ...(url.searchParams.get("resourceId") ? { resourceId: url.searchParams.get("resourceId")! } : {}),
        ...(url.searchParams.get("actorId") ? { actorId: url.searchParams.get("actorId")! } : {}),
        ...(limitParam ? { limit: Number(limitParam) } : {}),
        ...(url.searchParams.get("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}),
      });
      return Response.json(result, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/folders" && request.method === "POST") {
      const session = await requireApiSession(request, env, "create a folder");
      const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
      if (!body || typeof body.name !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Folder 'name' is required.");
      }
      const folder = await env.ORG_DO.getByName(doNames.org(session.orgId)).createFolder({
        name: body.name,
        actor: auditActorFromSession(session),
      });
      return Response.json(folder, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    const folderMatch = CONSOLE_FOLDER_RE.exec(url.pathname);
    if (folderMatch && request.method === "PATCH") {
      const session = await requireApiSession(request, env, "rename a folder");
      const folderId = decodeURIComponent(folderMatch[1]!);
      const body = (await request.json().catch(() => null)) as { name?: unknown } | null;
      if (!body || typeof body.name !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Folder 'name' is required.");
      }
      const folder = await env.ORG_DO.getByName(doNames.org(session.orgId)).renameFolder({
        folderId,
        name: body.name,
        actor: auditActorFromSession(session),
      });
      return Response.json(folder, { headers: { "Cache-Control": "no-store" } });
    }

    if (folderMatch && request.method === "DELETE") {
      const session = await requireApiSession(request, env, "delete a folder");
      const folderId = decodeURIComponent(folderMatch[1]!);
      const deleted = await env.ORG_DO.getByName(doNames.org(session.orgId)).deleteFolder({
        folderId,
        actor: auditActorFromSession(session),
      });
      return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/api-keys" && request.method === "POST") {
      const session = await requireApiSession(request, env, "issue an API key");
      const orgStub = env.ORG_DO.getByName(doNames.org(session.orgId));
      const key = await orgStub.issueApiKey({
        principalId: session.userId,
        principalType: "user",
        scopes: ["*"],
        actor: auditActorFromSession(session),
      });
      return Response.json(key, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/agents" && request.method === "POST") {
      const session = await requireApiSession(request, env, "register an agent");
      const body = (await request.json()) as {
        name?: string;
        kind?: "coding" | "runtime";
        scopes?: string[];
      };
      if (!body.name?.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Agent 'name' is required.");
      }
      const client = await createBouncerAgentClient(env, url.origin, session, {
        name: body.name.trim(),
        kind: body.kind ?? "coding",
        scopes: body.scopes ?? ["*"],
      });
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
      const session = await requireApiSession(request, env, "mint agent tokens");
      const clientId = decodeURIComponent(agentTokenMatch[1]!);
      const body = (await request.json().catch(() => ({}))) as {
        clientSecret?: string;
        rotate?: boolean;
        scope?: string;
      };
      const headers = new Headers({ "Cache-Control": "no-store" });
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
      const rotated = await rotateAndMintBouncerAgentToken(
        env,
        url.origin,
        session,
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
      const session = await requireApiSession(request, env, "revoke agent clients");
      const clientId = decodeURIComponent(agentDeleteMatch[1]!);
      const deleted = await deleteBouncerAgentClient(env, url.origin, session, clientId);
      return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
    }

    // Console Organization management (Bouncer Orgs + instant org switching + coworker invites)
    // Switching organizations is Bouncer's `POST /auth/switch-org` (handleBouncerRequest).
    if (url.pathname === "/api/console/orgs" && request.method === "POST") {
      const session = await requireApiSession(request, env, "create an organization");
      if (session.impersonating) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          "Cannot create an organization while impersonating.",
          { hint: "Stop impersonating first." },
        );
      }
      const input = parseBouncerOrgCreateInput(await request.json().catch(() => null));
      if ((input.domains !== undefined || input.auto_join_domains !== undefined) && !session.appAdmin) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          "Only Flamingo superadmins can configure organization auto-join domains.",
        );
      }
      const created = await createBouncerOrg(env, url.origin, session, input);
      return Response.json({ organization: created }, { status: 201, headers: { "Cache-Control": "no-store" } });
    }

    const consoleOrgMatch = CONSOLE_ORG_RE.exec(url.pathname);
    if (consoleOrgMatch && request.method === "PATCH") {
      const session = await requireApiSession(request, env, "update an organization");
      const orgId = decodeURIComponent(consoleOrgMatch[1]!);
      if (session.impersonating && orgId !== session.bouncerOrgId) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          "While impersonating, organization edits are restricted to the active organization.",
        );
      }
      const patch = parseBouncerOrgUpdateInput(await request.json().catch(() => null));
      if ((patch.domains !== undefined || patch.auto_join_domains !== undefined) && !session.appAdmin) {
        throw new FlamingoError(
          "FORBIDDEN_SCOPE",
          "Only Flamingo superadmins can configure organization auto-join domains.",
        );
      }
      const updated = await updateBouncerOrg(env, url.origin, session, orgId, patch);
      return Response.json({ organization: updated }, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/orgs/invitations" && request.method === "POST") {
      const session = await requireApiSession(request, env, "invite members");
      const body = (await request.json()) as { email?: string; role?: string };
      if (!body.email?.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Coworker 'email' is required.");
      }
      const invite = await createBouncerOrgInvitation(env, url.origin, session, {
        email: body.email.trim(),
        role: body.role?.trim() || "member",
      });
      const headers = new Headers({ "Cache-Control": "no-store" });
      return Response.json(invite, { status: 201, headers });
    }

    const inviteDeleteMatch = CONSOLE_INVITE_DELETE_RE.exec(url.pathname);
    if (inviteDeleteMatch && request.method === "DELETE") {
      const session = await requireApiSession(request, env, "revoke invitations");
      const invitationId = decodeURIComponent(inviteDeleteMatch[1]!);
      const revoked = await revokeBouncerOrgInvitation(env, url.origin, session, invitationId);
      return Response.json(revoked, { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/org/theme" && request.method === "GET") {
      const session = await requireApiSession(request, env, "read organization styling");
      const record = (await env.ORG_DO.getByName(doNames.org(session.orgId)).getOrgTheme()) as OrgThemeRecord | null;
      return Response.json(resolveOrgTheme(record), { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/console/org/theme" && (request.method === "PUT" || request.method === "DELETE")) {
      const session = await requireApiSession(request, env, "customize organization styling");
      const auth = await resolveAuthFromBouncerSession(env, session);
      await assertOrgAdmin(env, auth, "customize organization styling");
      let theme: OrgThemeInput | null = null;
      if (request.method === "PUT") {
        const raw = (await request.json().catch(() => null)) as { theme?: unknown } | null;
        if (raw === null || !("theme" in raw)) {
          throw new FlamingoError("INVALID_QUERY", "Request body must be JSON with a 'theme' object (or null to reset).");
        }
        if (raw.theme !== null) {
          const parsed = OrgThemeInputSchema.safeParse(raw.theme);
          if (!parsed.success) {
            throw new FlamingoError(
              "INVALID_QUERY",
              `Invalid organization theme: ${parsed.error.issues.map((i) => `${i.path.join(".") || "theme"}: ${i.message}`).join("; ")}`,
            );
          }
          theme = parsed.data;
        }
      }
      const { record } = (await env.ORG_DO.getByName(doNames.org(session.orgId)).setOrgTheme(
        theme,
        session.userId,
        auditActorFromSession(session),
      )) as { record: OrgThemeRecord | null; version: number };
      return Response.json(resolveOrgTheme(record), { headers: { "Cache-Control": "no-store" } });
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
        orgName?: string;
        ownerName?: string;
        agentName?: string;
        agentScopes?: string[];
        opsLimit?: number;
      };
      const orgId = createId("org");
      const ownerUserId = createId("user");
      const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
      await orgStub.initOrg({
        orgId,
        name: body.orgName ?? "Flamingo Organization",
        opsLimit: body.opsLimit ?? 100_000,
      });
      const userStub = env.USER_DO.getByName(doNames.user(ownerUserId));
      await userStub.upsertUser({ userId: ownerUserId, displayName: body.ownerName ?? "Owner" });
      await userStub.linkOrg(orgId);
      const memberStub = env.MEMBER_DO.getByName(doNames.member(orgId, ownerUserId));
      await memberStub.upsertMember({
        orgId,
        principalId: ownerUserId,
        principalType: "user",
        roles: ["admin", "member"],
        dbGrants: ["*"],
      });
      const ownerKey = await orgStub.issueApiKey({
        principalId: ownerUserId,
        principalType: "user",
        scopes: ["*"],
      });
      const agent = await orgStub.registerAgent({
        name: body.agentName ?? "pi-agent",
        kind: "coding",
        scopes: body.agentScopes ?? ["*"],
        roles: ["admin", "agent"],
      });
      return Response.json(
        {
          orgId,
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
      // A WebSocket upgrade cannot set cookies, so the session is read without refreshing.
      const sameOrigin = isSameOriginRequest(request, url);
      const session = sameOrigin ? await apiSession(request, env) : null;
      const previewCookie = sameOrigin ? sitePreviewCookieFrom(request) : null;
      return await newWorkersRpcResponse(request, new FlamingoRpcRoot(env, url.origin, session, previewCookie), RPC_SESSION_OPTIONS);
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
        throw new FlamingoError("INVALID_QUERY", "org_id is required for OAuth client registration.", {
          hint: "MCP clients should register with Bouncer, the authorization server named in /.well-known/oauth-protected-resource/mcp. Flamingo's own /oauth/register is for clients of one organization (pass its org_id).",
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

      const auth =
        !userToken && session
          ? await resolveAuthFromBouncerSession(env, session, {
              orgId,
              databaseId: params.database_id,
              sessionId: params.session_id,
            })
          : await resolveAuthContext(env, {
              orgId,
              token: userToken,
              origin: url.origin,
              databaseId: params.database_id,
              sessionId: params.session_id,
            });
      if (!auth.uid) {
        throw new FlamingoError("UNAUTHENTICATED", "User authentication required to approve OAuth consent.");
      }

      const requestedScopes = (params.scope ?? "org:read data:read data:write")
        .split(/\s+/)
        .filter(Boolean);
      const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
      const { code, expiresIn } = await orgStub.createAuthorizationCode({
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
        "Unsupported grant_type. Use 'authorization_code' (with S256 PKCE) or 'client_credentials'.",
      );
    }

    // 3. OAuth 2.1-only MCP Server (Streamable HTTP via createMcpHandler + MCP SDK v2)
    if (url.pathname === "/mcp") {
      return await handleMcpRequest(request, env, ctx);
    }

    // 3b. Pure-HTTP JSON Command API (/v1/commands & /v1/commands/:name)
    const commandApiResponse = await handleCommandApiRequest(request, env, url);
    if (commandApiResponse) return commandApiResponse;

    // 4. Agent-first Markdown documentation (/llms.txt & /docs/:slug.md)
    // Browser HTML requests to /docs and /docs/:slug fall through to TanStack Start.
    if (url.pathname === "/install.sh" && request.method === "GET") {
      throw new FlamingoError("NOT_FOUND", "The Flamingo shell installer has been retired.", {
        hint: "Run 'npx @semistrict/flamingo --help' with Node.js 22 or newer.",
      });
    }
    if (url.pathname === "/llms.txt" && request.method === "GET") {
      return new Response(getEmbeddedDoc("llms"), {
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      });
    }
    if (url.pathname === "/" && request.method === "GET") {
      const accept = request.headers.get("Accept") ?? "";
      const userAgent = request.headers.get("User-Agent") ?? "";
      const wantsMarkdown =
        !accept.includes("text/html") &&
        (accept.includes("text/markdown") || /^(?:curl|wget|httpie)\//i.test(userAgent));
      if (wantsMarkdown) {
        return new Response(getEmbeddedDoc("llms"), {
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            Vary: "Accept, User-Agent",
          },
        });
      }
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
    //    /fonts (Google Fonts), outside APIs (`flamingo:apis`) and their OAuth connections,
    //    human-entered secrets.
    const siteResponse =
      handleBundleRequest(request, url) ??
      (await handleNpmRequest(request, url)) ??
      (await handleFontsRequest(request, url)) ??
      (await handleExtensionSandboxRequest(request, env, url)) ??
      (await handleSitePageRequest(request, env, url)) ??
      (await handleApiRequest(request, env, url)) ??
      (await handleSecretRequestPage(request, env, url));
    if (siteResponse) return siteResponse;

    // 6b. Generic Extensions API (database-scoped or org-wide: list, install from tarball or release URL, remove)
    const dbExtMatch = DB_EXTENSIONS_PATTERN.exec(url);
    const orgExtMatch = dbExtMatch ? null : ORG_EXTENSIONS_PATTERN.exec(url);
    if (dbExtMatch || orgExtMatch) {
      const orgId = decodeURIComponent((dbExtMatch ?? orgExtMatch)!.pathname.groups.orgId!);
      const databaseId = dbExtMatch ? decodeURIComponent(dbExtMatch.pathname.groups.databaseId!) : undefined;
      const scope: "database" | "org" = databaseId ? "database" : "org";
      const bearer = bearerTokenFrom(request);
      if (
        !bearer &&
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        request.headers.get(SITE_REQUEST_HEADER) !== "1" &&
        !isSameOriginRequest(request, url)
      ) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Cross-origin cookie write rejected.");
      }
      const session = bearer ? null : (await readBouncerSession(request, env, { refresh: true })).session;
      const auth = bearer
        ? await resolveAuthContext(env, {
            orgId,
            token: bearer,
            origin: url.origin,
            databaseId,
          })
        : session
          ? await resolveAuthFromBouncerSession(env, session, { orgId, databaseId })
          : (() => {
              throw new FlamingoError("UNAUTHENTICATED", "Sign in or provide a Bearer token to manage extensions.");
            })();

      if (request.method === "GET") {
        const extensions = databaseId
          ? await listEffectiveExtensions(env, orgId, databaseId)
          : await listOrgExtensions(env, orgId);
        return Response.json({
          extensions,
          featured: parseFeaturedExtensions(env),
        });
      }
      if (request.method === "POST") {
        const ct = (request.headers.get("Content-Type") ?? "").toLowerCase();
        if (ct.includes("application/json")) {
          const body = (await request.json().catch(() => ({}))) as {
            source?: string;
            sha256?: string;
          };
          if (typeof body.source !== "string" || !body.source.trim()) {
            throw new FlamingoError("INVALID_QUERY", "Missing 'source' (featured slug or https:// .tar.gz URL).");
          }
          const installed = await installExtensionFromSource(env, auth, {
            scope,
            databaseId,
            source: body.source,
            expectedSha256: typeof body.sha256 === "string" ? body.sha256 : undefined,
          });
          return Response.json(installed, { status: 201 });
        }
        // Raw `.tar.gz` binary upload (used by `npx @semistrict/flamingo extensions push ./dir`)
        const bytes = new Uint8Array(await request.arrayBuffer());
        const sourceUrl = request.headers.get("X-Flamingo-Extension-Source");
        const expectedSha256 = request.headers.get("X-Flamingo-Extension-Sha256") ?? undefined;
        const installed = await installExtensionFromTarball(env, auth, {
          scope,
          databaseId,
          tarball: bytes,
          sourceUrl,
          expectedSha256,
        });
        return Response.json(installed, { status: 201 });
      }
      if (request.method === "DELETE") {
        const body = (await request.json().catch(() => ({}))) as { extensionId?: string; id?: string };
        const extensionId =
          url.searchParams.get("id") ||
          (typeof body.extensionId === "string" ? body.extensionId : typeof body.id === "string" ? body.id : "");
        if (!extensionId.trim()) {
          throw new FlamingoError("INVALID_QUERY", "Provide extensionId to remove.");
        }
        const res = databaseId
          ? await env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).removeExtension(
              auth,
              extensionId.trim(),
            )
          : await (async () => {
              if (auth.principalType !== "service" && !auth.member?.roles.includes("admin")) {
                throw new FlamingoError("FORBIDDEN_SCOPE", "Org-wide extensions require the 'admin' role.");
              }
              return env.ORG_DO.getByName(doNames.org(orgId)).removeExtension(extensionId.trim());
            })();
        return Response.json(res);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }

    // 7a. Worker-Signed Asset Download (GET/HEAD /v1/assets/get/:token)
    if (url.pathname.startsWith(ASSET_DOWNLOAD_PATH_PREFIX)) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      const token = url.pathname.slice(ASSET_DOWNLOAD_PATH_PREFIX.length);
      const payload = token ? await readAssetDownloadToken(env, token) : null;
      if (!payload) {
        throw new FlamingoError("UNAUTHENTICATED", "Asset download link is invalid or expired.");
      }
      // The owning database hands out the object's key now (and refuses once its key is revoked).
      const object = await env.DATABASE_DO.getByName(doNames.database(payload.org, payload.db)).assetObject(payload.target, "read");
      const headers = new Headers(SANDBOX_RESOURCE_HEADERS);
      headers.set("Content-Type", object.contentType || "application/octet-stream");
      headers.set("Cache-Control", object.cacheControl);
      const served = await serveStoredObject(assetStore(env), object.ref, request, headers);
      if (!served) throw new FlamingoError("NOT_FOUND", "Asset object not found in storage.");
      return served;
    }

    // 7b. Worker-Signed Asset Upload (PUT /v1/assets/put/:token)
    if (url.pathname.startsWith(ASSET_UPLOAD_PATH_PREFIX)) {
      const corsHeaders = uploadCorsHeaders(["PUT"]);
      const refused = preflightOrRefuse(request, ["PUT"], corsHeaders);
      if (refused) return refused;
      const token = url.pathname.slice(ASSET_UPLOAD_PATH_PREFIX.length);
      const payload = token ? await readAssetUploadToken(env, token) : null;
      if (!payload) {
        throw new FlamingoError("UNAUTHENTICATED", "Asset upload link is invalid or expired.");
      }
      const assetId = "assetId" in payload.target ? payload.target.assetId : undefined;
      const declared = declaredLength(request);
      if (declared !== null && declared !== payload.size) throw bodySizeError(assetId, payload.size, declared);
      if (payload.size > 0 && !request.body) throw bodySizeError(assetId, payload.size, 0);
      // The owning database hands out where (and under which key) the file goes, while it awaits its upload.
      const database = env.DATABASE_DO.getByName(doNames.database(payload.org, payload.db));
      const object = await database.assetObject(payload.target, "upload");
      // The bytes pass through here in one piece, so their hash is computed (and recorded) as they do.
      const body = payload.size === 0 || !request.body ? null : sha256WhilePassing(request.body);
      let stored: StoredObjectInfo | null;
      try {
        // A stream is stored only if it is exactly `size` bytes long, and only if the file has no
        // object yet: once uploaded, its bytes never change (the record may have committed, and
        // verified them, while this body streamed in).
        stored = await assetStore(env).create(object.ref, body?.body ?? new Uint8Array(0), {
          contentType: object.contentType,
          sizeBytes: payload.size,
        });
      } catch (err) {
        // A failed write stores nothing: the body's length was wrong (the sender's mistake), or
        // storage failed (the same request may be sent again).
        if (err instanceof ObjectBodySizeError) throw bodySizeError(assetId, payload.size, err.receivedBytes);
        throw storageFailedError(assetId, null, err);
      }
      if (!stored) throw notAwaitingUploadError();
      // The file may have moved to a new object while the body streamed in (re-encryption).
      await database.assetUploadStored(payload.target, object.ref.objectKey, body ? await body.sha256 : await sha256Hex(new Uint8Array(0)));
      return new Response(null, { status: 200, headers: { ...corsHeaders, ETag: stored.httpEtag } });
    }

    // 7c. Worker-Signed Multipart Upload Part (PUT /v1/assets/part/:token)
    if (url.pathname.startsWith(ASSET_PART_PATH_PREFIX)) {
      const corsHeaders = uploadCorsHeaders(["PUT"]);
      const refused = preflightOrRefuse(request, ["PUT"], corsHeaders);
      if (refused) return refused;
      const token = url.pathname.slice(ASSET_PART_PATH_PREFIX.length);
      const payload = token ? await readAssetPartToken(env, token) : null;
      if (!payload) throw new FlamingoError("UNAUTHENTICATED", "Upload part link is invalid or expired.");
      const target = { assetId: payload.assetId, uploadId: payload.uploadId };
      const part = { partNumber: payload.partNumber, sizeBytes: payload.size };
      const declared = declaredLength(request);
      if ((declared !== null && declared !== payload.size) || !request.body) {
        throw partSizeError(payload.assetId, payload.partNumber, payload.size, declared ?? 0);
      }
      const database = env.DATABASE_DO.getByName(doNames.database(payload.org, payload.db));
      // The owning database hands out where (and under which key) the part goes, while the file awaits this upload.
      const where = await database.assetUploadPart(target, part);
      let stored: { etag: string } | null;
      try {
        // Stored only if exactly the part's size (sending a part again replaces it).
        stored = await assetStore(env).uploadPart(where.ref, where.storageUploadId, payload.partNumber, request.body, payload.size);
      } catch (err) {
        // A failed write stores nothing: the part's length was wrong (the sender's mistake), or
        // storage failed, and the client sends that part again (every accepted part is kept).
        if (err instanceof ObjectBodySizeError) throw partSizeError(payload.assetId, payload.partNumber, payload.size, err.receivedBytes);
        throw storageFailedError(payload.assetId, payload.partNumber, err);
      }
      // Recorded only while the upload is still open (it may have completed or moved meanwhile).
      await database.assetUploadPartStored(target, { ...part, etag: stored?.etag ?? null });
      return new Response(null, { status: 200, headers: { ...corsHeaders, ETag: `"${stored!.etag}"` } });
    }

    // 7d. Worker-Signed Multipart Upload Completion and Abort (POST / DELETE /v1/assets/multipart/:token)
    if (url.pathname.startsWith(ASSET_MULTIPART_PATH_PREFIX)) {
      const corsHeaders = uploadCorsHeaders(["POST", "DELETE"]);
      const refused = preflightOrRefuse(request, ["POST", "DELETE"], corsHeaders);
      if (refused) return refused;
      const token = url.pathname.slice(ASSET_MULTIPART_PATH_PREFIX.length);
      const payload = token ? await readAssetMultipartToken(env, token) : null;
      if (!payload) throw new FlamingoError("UNAUTHENTICATED", "Upload link is invalid or expired.");
      const target = { assetId: payload.assetId, uploadId: payload.uploadId };
      const database = env.DATABASE_DO.getByName(doNames.database(payload.org, payload.db));
      const result = request.method === "POST" ? await database.completeAssetUpload(target) : await database.abortAssetUpload(target);
      return Response.json(result, { headers: corsHeaders });
    }

    // 7. Single-Step Binary Proxy Upload (< 1 MiB): the DatabaseDO stores it under its key
    const uploadMatch = ASSET_UPLOAD_PATTERN.exec(url);
    if (uploadMatch && request.method === "POST") {
      const orgId = uploadMatch.pathname.groups.orgId!;
      const databaseId = uploadMatch.pathname.groups.databaseId!;
      const { auth } = await resolveSiteViewer(env, request, {
        orgId,
        databaseId,
        sessionId: request.headers.get("X-Flamingo-Session") ?? undefined,
      });
      if (!hasScope(auth, "assets:write")) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'assets:write' scope.", {
          details: { requiredScope: "assets:write" },
        });
      }

      const tooLarge = () =>
        new FlamingoError("ASSET_TOO_LARGE", "Proxy upload endpoint is limited to files < 1 MiB.", {
          hint: "Create an upload intent instead (createAssetIntent / assets_upload with sizeBytes), then PUT the file to its uploadUrl.",
        });
      const contentLengthHeader = request.headers.get("Content-Length");
      if (contentLengthHeader && Number(contentLengthHeader) >= MAX_PROXY_ASSET_BYTES) throw tooLarge();
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength >= MAX_PROXY_ASSET_BYTES) throw tooLarge();

      const staged = await env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).uploadSmallAsset(auth, {
        filename: url.searchParams.get("filename") || "upload.bin",
        mimeType: request.headers.get("Content-Type") || "application/octet-stream",
        bytes,
      });
      return Response.json(staged, { status: 201 });
    }

    // 8. Hibernating WebSocket LiveQuery Upgrade -> DatabaseDO
    const rtMatch = REALTIME_PATTERN.exec(url);
    if (rtMatch) {
      const orgId = rtMatch.pathname.groups.orgId!;
      const databaseId = rtMatch.pathname.groups.databaseId!;
      const rtToken = bearerTokenFrom(request) ?? url.searchParams.get("token");
      const rtSessionId =
        request.headers.get("X-Flamingo-Session") ??
        url.searchParams.get("sessionId") ??
        undefined;
      // Browsers let any site open WebSockets: only same-origin pages may use the session cookie.
      const sameOrigin = isSameOriginRequest(request, url);
      const preview =
        !rtToken && sameOrigin
          ? await resolveSitePreviewCookie(env, sitePreviewCookieFrom(request), { orgId, databaseId })
          : null;
      const auth = rtToken
        ? await resolveAuthContext(env, {
            orgId,
            databaseId,
            token: rtToken,
            origin: url.origin,
            sessionId: rtSessionId,
          })
        : preview
          ? preview.auth
          : await siteViewerAuth(
              env,
              sameOrigin ? await apiSession(request, env) : null,
              { orgId, databaseId, sessionId: rtSessionId },
            );

      if (!hasScope(auth, "data:read")) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:read' scope.", {
          details: { requiredScope: "data:read" },
        });
      }

      const enforceRules = url.searchParams.get("enforceRules") === "1";
      const effectiveAuth = enforceRules ? { ...auth, enforceRules: true } : auth;

      const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
      const headers = new Headers(request.headers);
      const bind = rtToken ? threadAuth(env, effectiveAuth, request.headers.get(THREAD_HEADER)) : undefined;
      const bound = bind ? await bind(databaseId) : effectiveAuth;
      headers.set(PRE_AUTH_HEADER, JSON.stringify(bound));
      // Only the code runner opens a binding's socket, never a client.
      headers.delete(BINDING_SOCKET_HEADER);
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
          hint: "Read GET /llms.txt for Flamingo endpoints (/auth/temporary, /v1/commands, /rpc, /mcp, /sites/:tnt/:db/*).",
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
 * The signed-in browser user for an API call, read without refreshing: these responses do not
 * carry the session cookie, and refresh tokens are single use. Page loads refresh the session.
 */
async function apiSession(request: Request, env: Env): Promise<FlamingoSession | null> {
  const expectSessionId = request.headers.get("X-Flamingo-Session-Id")?.trim() || undefined;
  return (await readBouncerSession(request, env, { refresh: false, expectSessionId })).session;
}

async function requireApiSession(request: Request, env: Env, action: string): Promise<FlamingoSession> {
  const expectSessionId = request.headers.get("X-Flamingo-Session-Id")?.trim() || undefined;
  const { session, sessionMismatch, impersonationEnded } = await readBouncerSession(request, env, {
    refresh: false,
    expectSessionId,
  });
  if (!session) {
    if (sessionMismatch || impersonationEnded) {
      throw new FlamingoError(
        "UNAUTHENTICATED",
        impersonationEnded
          ? `Your impersonation session ended before completing this request to ${action}.`
          : `Your browser session changed in another tab before completing this request to ${action}.`,
        { hint: "Reload the page and try again." },
      );
    }
    throw new FlamingoError("UNAUTHENTICATED", `Sign in with Bouncer to ${action}.`, {
      hint: "Sign in at /auth/login, or reload the page to renew your session.",
    });
  }
  return session;
}

/**
 * Require a superadmin (a Bouncer app admin, see `isBouncerAppAdmin`), authenticated by a Bouncer user ID token or
 * access token (`Authorization: Bearer`, e.g. from the device-authorization grant) or by a Bouncer
 * browser session. Returns the caller's id.
 */
async function requireSuperadmin(request: Request, env: Env, origin: string): Promise<{ userId: string }> {
  const bearer = bearerTokenFrom(request);
  if (bearer) {
    const claims = isBouncerAccessToken(bearer, getBouncerIssuerUrl(env))
      ? await verifyBouncerAccessToken(env, bearer, `${origin}/mcp`)
      : await verifyBouncerIdToken(env, bearer, origin);
    if (isBouncerAppAdmin(claims)) {
      return { userId: claims.sub };
    }
    throw new FlamingoError("FORBIDDEN_SCOPE", "The superadmin API is restricted to Flamingo superadmins.");
  }
  const session = await requireApiSession(request, env, "use the superadmin API (or send a Bouncer access token)");
  if (!session.appAdmin) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "The superadmin API is restricted to Flamingo superadmins.");
  }
  return { userId: session.userId };
}

/** CORS headers of a Worker-signed upload URL (browsers upload to it from any origin). */
function uploadCorsHeaders(methods: string[]): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": [...methods, "OPTIONS"].join(", "),
    "Access-Control-Allow-Headers": "Content-Type, Content-Length",
  };
}

/** The answer to a CORS preflight or a method the URL does not take; `null` for a request to serve. */
function preflightOrRefuse(request: Request, methods: string[], corsHeaders: Record<string, string>): Response | null {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (methods.includes(request.method)) return null;
  return new Response("Method not allowed", { status: 405, headers: { ...corsHeaders, Allow: [...methods, "OPTIONS"].join(", ") } });
}

/** The request's `Content-Length` (`null` when absent; `NaN` when malformed, which matches no size). */
function declaredLength(request: Request): number | null {
  const header = request.headers.get("Content-Length");
  return header === null ? null : Number(header);
}

function parseDomainsField(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    throw new FlamingoError("INVALID_QUERY", "'domains' must be an array of domain strings.");
  }
  return raw
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ""))
    .filter(Boolean);
}

function parseBouncerOrgCreateInput(raw: unknown): BouncerOrgCreateInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.");
  }
  const body = raw as Record<string, unknown>;
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) {
    throw new FlamingoError("INVALID_QUERY", "Organization 'name' is required.");
  }
  const out: BouncerOrgCreateInput = { name };
  if (body.slug !== undefined) {
    if (typeof body.slug !== "string" || !body.slug.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Organization 'slug' must be a non-empty string.");
    }
    out.slug = body.slug.trim();
  }
  if (body.domains !== undefined) {
    out.domains = parseDomainsField(body.domains);
  }
  if (body.auto_join_domains !== undefined) {
    if (typeof body.auto_join_domains !== "boolean") {
      throw new FlamingoError("INVALID_QUERY", "'auto_join_domains' must be a boolean.");
    }
    out.auto_join_domains = body.auto_join_domains;
  }
  return out;
}

function parseBouncerOrgUpdateInput(raw: unknown): BouncerOrgUpdateInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.");
  }
  const body = raw as Record<string, unknown>;
  const out: BouncerOrgUpdateInput = {};
  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Organization 'name' must be a non-empty string.");
    }
    out.name = body.name.trim();
  }
  if (body.slug !== undefined) {
    if (typeof body.slug !== "string" || !body.slug.trim()) {
      throw new FlamingoError("INVALID_QUERY", "Organization 'slug' must be a non-empty string.");
    }
    out.slug = body.slug.trim();
  }
  if (body.domains !== undefined) {
    out.domains = parseDomainsField(body.domains);
  }
  if (body.auto_join_domains !== undefined) {
    if (typeof body.auto_join_domains !== "boolean") {
      throw new FlamingoError("INVALID_QUERY", "'auto_join_domains' must be a boolean.");
    }
    out.auto_join_domains = body.auto_join_domains;
  }
  if (Object.keys(out).length === 0) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Provide at least one field to update: 'name', 'slug', 'domains', or 'auto_join_domains'.",
    );
  }
  return out;
}
