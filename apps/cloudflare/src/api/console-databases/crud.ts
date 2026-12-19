import { DatabaseSurfaceSchema, doNames, FlamingoError } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import { isSameOriginRequest } from "../../http.ts";
import { auditActorFromSession, orgMemberOnly, resolveAuthFromBouncerSession } from "../../auth.ts";
import { authorizedCatalog, createDatabase } from "../../templates.ts";
import { cloneDatabase } from "../../copies.ts";
import { validateSlugInput } from "../../dos/org-slugs.ts";
import { normalizeSubdomainBase, resolveDatabaseSiteUrl } from "../../lib/site-url.ts";
import { renderOrServeSitePreview } from "../../sites/site-preview.ts";
import { requireApiSession } from "../shared.ts";
import { methodNotAllowed, requireConsoleDbOwner } from "./auth.ts";

export interface ConsoleDatabaseSlugResponse {
  databaseId: string;
  slug: string | null;
  orgSlug: string | null;
  aliases: string[];
  canonicalUrl: string;
}

const CONSOLE_DATABASE_RE = /^\/api\/console\/databases\/([^/]+)$/;
const CONSOLE_DATABASE_SLUG_RE = /^\/api\/console\/databases\/([^/]+)\/slug$/;
const CONSOLE_DATABASE_FOLDER_RE = /^\/api\/console\/databases\/([^/]+)\/folder$/;
const CONSOLE_DATABASE_CLONE_RE = /^\/api\/console\/databases\/([^/]+)\/clone$/;
const CONSOLE_DATABASE_STAR_RE = /^\/api\/console\/databases\/([^/]+)\/star$/;
const CONSOLE_DATABASE_MUTE_RE = /^\/api\/console\/databases\/([^/]+)\/mute$/;
const CONSOLE_DATABASE_OPEN_RE = /^\/api\/console\/databases\/([^/]+)\/open$/;
const CONSOLE_DATABASE_SITE_PREVIEW_RE = /^\/api\/console\/databases\/([^/]+)\/site-preview$/;

export async function handleConsoleDatabasesCrudRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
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

  const dbSlugMatch = CONSOLE_DATABASE_SLUG_RE.exec(url.pathname);
  if (dbSlugMatch) {
    if (request.method !== "GET") {
      return methodNotAllowed("GET", request.method);
    }
    const databaseId = decodeURIComponent(dbSlugMatch[1]!);
    const { session, org } = await requireConsoleDbOwner(
      request,
      env,
      databaseId,
      "view this database's URL slug and redirects",
    );
    const [meta, orgSlug, aliases] = await Promise.all([
      org.getDatabaseMeta(databaseId),
      org.getOrgSlug(),
      org.listDatabaseSlugAliases(databaseId),
    ]);
    if (!meta) {
      throw new FlamingoError("NOT_FOUND", `Database '${databaseId}' not found.`);
    }
    const slug = meta.slug ?? null;
    const canonicalUrl = resolveDatabaseSiteUrl({
      origin: url.origin,
      subdomainBase: normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE),
      orgId: session.orgId,
      orgSlug,
      databaseId,
      databaseSlug: slug,
      siteRoute: meta.siteRoute ?? null,
      hasSite: true,
    });
    const payload: ConsoleDatabaseSlugResponse = {
      databaseId,
      slug,
      orgSlug,
      aliases,
      canonicalUrl,
    };
    return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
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
    const databaseId = decodeURIComponent(dbRenameMatch[1]!);
    const body = (await request.json().catch(() => null)) as {
      name?: unknown;
      slug?: unknown;
    } | null;
    const hasName = body !== null && body.name !== undefined;
    const hasSlug = body !== null && body.slug !== undefined;
    if (!hasName && !hasSlug) {
      throw new FlamingoError("INVALID_QUERY", "Provide database 'name' and/or 'slug'.");
    }
    if (hasName && typeof body.name !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Database 'name' must be a string.");
    }
    if (hasSlug && typeof body.slug !== "string") {
      throw new FlamingoError("INVALID_QUERY", "Database 'slug' must be a string.");
    }
    const normalizedSlug = hasSlug ? validateSlugInput(body.slug as string, "database") : null;

    const session = await requireApiSession(
      request,
      env,
      hasSlug && !hasName ? "update a database URL slug" : "rename a database",
    );
    const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
    const org = await authorizedCatalog(env, auth, "db:manage", [databaseId]);
    const actor = auditActorFromSession(session);

    const [updated, orgSlug] = await Promise.all([
      org.updateDatabase({
        databaseId,
        ...(hasName ? { name: body!.name as string } : {}),
        ...(normalizedSlug !== null ? { slug: normalizedSlug } : {}),
        actor,
      }),
      org.getOrgSlug().catch(() => null),
    ]);

    const siteSubdomainBase = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);
    const siteUrl = resolveDatabaseSiteUrl({
      origin: url.origin,
      subdomainBase: siteSubdomainBase,
      orgId: session.orgId,
      orgSlug,
      databaseId: updated.id,
      databaseSlug: updated.slug,
      siteRoute: updated.siteRoute,
      hasSite: Boolean(updated.hasSite) || normalizedSlug !== null,
    });
    return Response.json(
      { ...updated, siteUrl },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (dbRenameMatch && request.method === "DELETE") {
    const session = await requireApiSession(request, env, "delete a database");
    const databaseId = decodeURIComponent(dbRenameMatch[1]!);
    const body = (await request.json().catch(() => null)) as { confirmDatabaseId?: unknown } | null;
    if (body && body.confirmDatabaseId !== undefined && body.confirmDatabaseId !== databaseId) {
      throw new FlamingoError("INVALID_QUERY", "confirmDatabaseId must match databaseId.");
    }
    const auth = await resolveAuthFromBouncerSession(env, session);
    const org = await authorizedCatalog(env, auth, "db:manage", [databaseId]);
    const deleted = await org.deleteDatabase({
      databaseId,
      confirmDatabaseId: databaseId,
      actor: auditActorFromSession(session),
    });
    return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
  }

  const dbCloneMatch = CONSOLE_DATABASE_CLONE_RE.exec(url.pathname);
  if (dbCloneMatch && request.method === "POST") {
    const session = await requireApiSession(request, env, "clone a database");
    const databaseId = decodeURIComponent(dbCloneMatch[1]!);
    const body = ((await request.json().catch(() => null)) ?? {}) as {
      name?: string;
      id?: string;
      folderId?: string | null;
    };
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
