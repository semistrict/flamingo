import { DatabaseSurfaceSchema, doNames, FlamingoError, type LogLevel, type LogSource } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { isSameOriginRequest } from "../http.ts";
import { orgMemberOnly, auditActorFromSession, resolveAuthFromBouncerSession } from "../auth.ts";
import { authorizedCatalog, createDatabase } from "../templates.ts";
import { cloneDatabase } from "../copies.ts";
import { renderOrServeSitePreview } from "../sites/site-preview.ts";
import { requireApiSession } from "./shared.ts";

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

export async function handleConsoleDatabasesRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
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
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage", [databaseId]);
    const updated = await org.renameDatabase({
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
      orgMemberOnly(await resolveAuthFromBouncerSession(env, session, { databaseId })),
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
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage", [databaseId]);
    const updated = await org.moveDatabase({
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
  return null;
}

export async function handleConsoleLogsAndFoldersRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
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
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "org:read");
    const result = await org.queryAuditLog({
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
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage");
    const folder = await org.createFolder({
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
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage");
    const folder = await org.renameFolder({
      folderId,
      name: body.name,
      actor: auditActorFromSession(session),
    });
    return Response.json(folder, { headers: { "Cache-Control": "no-store" } });
  }

  if (folderMatch && request.method === "DELETE") {
    const session = await requireApiSession(request, env, "delete a folder");
    const folderId = decodeURIComponent(folderMatch[1]!);
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage");
    const deleted = await org.deleteFolder({
      folderId,
      actor: auditActorFromSession(session),
    });
    return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
  }
  return null;
}

/** `?minLevel=warn&source=page,api` as a log filter (validated by the database). */
function logFilterFromSearch(params: URLSearchParams): { minLevel?: LogLevel; sources?: LogSource[] } {
  const source = params.get("source");
  return {
    ...(params.get("minLevel") ? { minLevel: params.get("minLevel") as LogLevel } : {}),
    ...(source ? { sources: source.split(",").filter(Boolean) as LogSource[] } : {}),
  };
}
