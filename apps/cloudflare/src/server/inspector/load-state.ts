import { doNames, isReservedPath, toFlamingoError } from "@flamingo/protocol";
import { resolveAuthFromBouncerSession } from "../../auth.ts";
import type { FlamingoSession } from "../../bouncer.ts";
import type { DatabaseInspectorOverview } from "../../dos/database-do.ts";
import type { Env } from "../../env.ts";
import { normalizeSubdomainBase, resolveDatabaseSiteUrl } from "../../lib/site-url.ts";
import { getPublicSignInInfo } from "../../sign-in/index.ts";
import type { PublicSessionUser } from "../console-fns.ts";
import {
  EMPTY_RECORDS_PAGE,
  INSPECTOR_PAGE_SIZE,
  toInspectorPage,
} from "../inspector-query.ts";
import type { InspectorPageData } from "./types.ts";

function formatInspectorErr(err: unknown): string {
  const flg = toFlamingoError(err);
  return flg.hint ? `${flg.message} (${flg.hint})` : flg.message;
}

function toInspectorSessionUser(session: FlamingoSession): PublicSessionUser {
  return {
    userId: session.userId,
    orgId: session.orgId,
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
  };
}

/**
 * Resolve `AuthContext` for Inspector server functions without an eager `DATABASE_DO.getPrincipalRoles`
 * RPC (`skipDatabaseRoles: true`); every Inspector RPC immediately hydrates roles and enforces
 * `assertOrg` / `assertGuestGrant` locally inside `DatabaseDO`.
 */
export function resolveInspectorAuth(env: Env, session: FlamingoSession, databaseId: string) {
  return resolveAuthFromBouncerSession(env, session, {
    orgId: session.orgId,
    databaseId,
    skipDatabaseRoles: true,
  });
}

/**
 * Load the Inspector overview and initial records page in a single `DatabaseDO` RPC
 * (`inspectOverview(..., { includeInitialRecords: true })`), overlapped with workspace state and
 * slug metadata in one `Promise.all`.
 */
export async function loadInspectorState(input: {
  env: Env;
  url: URL;
  session: FlamingoSession;
  databaseId: string;
  collection?: string;
}): Promise<InspectorPageData> {
  const { env, url, session, databaseId, collection } = input;
  try {
    const auth = await resolveInspectorAuth(env, session, databaseId);
    const dbStub = env.DATABASE_DO.getByName(doNames.site(session.orgId, databaseId));
    const orgStub = env.ORG_DO.getByName(doNames.org(auth.orgId));
    const memberStub = env.MEMBER_DO.getByName(doNames.member(session.orgId, session.userId));

    const [rawOverview, memberDbState, slugContext] = await Promise.all([
      Promise.resolve(
        dbStub.inspectOverview(auth, {
          includeInitialRecords: true,
          initialCollection: collection ?? null,
          recordLimit: INSPECTOR_PAGE_SIZE,
        }) as unknown as Promise<DatabaseInspectorOverview>,
      ),
      session.impersonating
        ? memberStub.getDatabaseWorkspaceState(databaseId).catch(() => null)
        : memberStub.recordDatabaseOpen({ databaseId, surface: "inspector" }).catch(() => null),
      orgStub
        .getDatabaseSlugContext(databaseId)
        .catch(() => ({ orgSlug: null, databaseSlug: null })),
    ]);

    const sortedCollections = [...rawOverview.collections].sort((a, b) => {
      const aIsSys = isReservedPath(a.path);
      const bIsSys = isReservedPath(b.path);
      if (aIsSys !== bIsSys) return aIsSys ? 1 : -1;
      return a.path.localeCompare(b.path);
    });
    const initial = rawOverview.initialRecords;
    const selectedCollection = initial?.selectedCollection ?? null;
    const records = initial?.response ? toInspectorPage(initial.response) : EMPTY_RECORDS_PAGE;
    const recordsError = initial?.error ?? null;
    const orgSlug = slugContext.orgSlug;
    const dbSlug = slugContext.databaseSlug;
    const siteSubdomainBase = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);
    const siteUrl = resolveDatabaseSiteUrl({
      origin: url.origin,
      subdomainBase: siteSubdomainBase,
      orgId: session.orgId,
      orgSlug,
      databaseId,
      databaseSlug: dbSlug,
      siteRoute: rawOverview.database.siteRoute,
      hasSite: true,
    });

    return {
      authenticated: true,
      origin: url.origin,
      signIn: getPublicSignInInfo(env),
      session: toInspectorSessionUser(session),
      overview: {
        database: {
          ...rawOverview.database,
          slug: dbSlug,
          siteUrl,
        },
        orgSlug,
        siteSubdomainBase,
        origin: url.origin,
        isOwner: rawOverview.isOwner,
        currentUserId: session.userId,
        isOrgAdmin: Boolean(!auth.isGuest && auth.member?.roles.includes("admin")),
        sessionId: session.sessionId,
        workspace: {
          starred: Boolean(memberDbState?.starred),
          muted: Boolean(memberDbState?.muted),
        },
        agents: rawOverview.agents ?? [],
        totalRecords: rawOverview.totalRecords,
        openCommentCount: rawOverview.openCommentCount ?? 0,
        collections: sortedCollections,
        activePresence: rawOverview.activePresence,
        rules: rawOverview.rules,
        roles: rawOverview.roles,
        checkpoints: rawOverview.checkpoints,
        assets: rawOverview.assets,
        sessions: rawOverview.sessions,
        indexes: rawOverview.indexes,
      },
      selectedCollection,
      records,
      recordsError,
      error: null,
    };
  } catch (err) {
    return {
      authenticated: true,
      origin: url.origin,
      signIn: getPublicSignInInfo(env),
      session: null,
      overview: null,
      selectedCollection: null,
      records: EMPTY_RECORDS_PAGE,
      recordsError: null,
      error: formatInspectorErr(err),
    };
  }
}
