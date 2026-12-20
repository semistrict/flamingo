import {
  doNames,
  type AuditActor,
  type AuthContext,
  type DatabaseFolder,
  type DatabaseSurface,
  type DatabaseTemplateInfo,
  type MemberDatabaseState,
  type MemberWorkspaceState,
  type OrgDefaultDbAccess,
  type OrgOverview,
} from "@flamingo/protocol";
import type { FlamingoSession } from "../bouncer.ts";
import type { Env } from "../env.ts";
import { normalizeSubdomainBase, resolveDatabaseSiteUrl } from "../lib/site-url.ts";
import { combineLoadedTemplates, loadFeaturedTemplates } from "../templates.ts";

export interface ConsoleDatabaseItem {
  id: string;
  name: string;
  slug: string | null;
  ownerId: string | null;
  folderId: string | null;
  createdAt: string;
  updatedAt: string | null;
  lastEditedBy: AuditActor | null;
  lastEditSummary: string | null;
  hasSite: boolean;
  siteRoute: string | null;
  siteUrl: string | null;
  siteUpdatedAt: string | null;
  sitePreviewVersion: string | null;
  sitePreviewCached: boolean;
  starred: boolean;
  starredAt: string | null;
  lastOpenedAt: string | null;
  lastOpenedSurface: DatabaseSurface | null;
  openCount: number;
  lastEditedByMeAt: string | null;
  muted: boolean;
}

export interface ConsoleOverview {
  orgId: string;
  name: string;
  orgSlug: string | null;
  siteSubdomainBase: string | null;
  /** Baseline role granted to all non-guest org members on every database in this org. */
  defaultDbAccess?: OrgDefaultDbAccess;
  quota: {
    opsUsed: number;
    opsLimit: number;
  };
  databases: ConsoleDatabaseItem[];
  folders: DatabaseFolder[];
  /** Templates new databases can start from: the org's own plus featured public ones. */
  templates: DatabaseTemplateInfo[];
  /** Current user's unread inbox event count in this org. */
  unreadInboxCount: number;
  /** Latest inbox sequence number for live watching. */
  inboxLastSeq: number;
  /** Initial `OrgDO` event hub sequence cursor for gap-free live watching after SSR. */
  orgEventsSeq?: number;
  /** Initial `OrgDO` event hub epoch paired with `orgEventsSeq`. */
  orgEventsEpoch?: string;
  /** Server timestamp (ms) when the overview was loaded, keeping relative views hydration-safe. */
  loadedAt: number;
  /** Whether the signed-in user holds the organization admin role. */
  isOrgAdmin: boolean;
  /** Whether the signed-in user is a guest in this organization. */
  isGuest: boolean;
}

export interface ConsoleOverviewBundle {
  caller: AuthContext;
  rawOverview: OrgOverview | null;
  templates: DatabaseTemplateInfo[];
  workspace: MemberWorkspaceState | null;
  isOrgAdmin: boolean;
  isGuest: boolean;
}

function isGuestCaller(caller: AuthContext): boolean {
  return Boolean(
    caller.isGuest || caller.member?.isGuest || caller.member?.roles.includes("guest"),
  );
}

/**
 * Load the organization overview, member workspace state, and optional visible templates
 * in a single DO RTT for non-guest sessions by overlapping `resolveAuth` with speculative
 * read-only `OrgDO.getOverview` and featured-template lookups.
 *
 * Security:
 * - Known guest sessions (`session.roles.includes("guest")`) never issue a speculative
 *   non-guest `getOverview` or featured-template lookup.
 * - If a stale non-guest cookie resolves to `isGuest: true` in `MemberDO`, all speculative
 *   overview and template data is discarded and `OrgDO.getOverview` is re-fetched using the
 *   authoritative guest `AuthContext` (with `templates: []`).
 */
export async function loadConsoleOverviewBundle(input: {
  request: Request;
  env: Env;
  session: FlamingoSession;
  includeTemplates: boolean;
  resolveAuth: (request: Request, env: Env, session: FlamingoSession) => Promise<AuthContext>;
}): Promise<ConsoleOverviewBundle> {
  const { request, env, session, includeTemplates, resolveAuth } = input;
  const orgStub = env.ORG_DO.getByName(doNames.org(session.orgId));
  const memberStub = env.MEMBER_DO.getByName(doNames.member(session.orgId, session.userId));

  if (session.roles.includes("guest")) {
    const [caller, workspace] = await Promise.all([
      resolveAuth(request, env, session),
      memberStub.getWorkspaceState().catch(() => null),
    ]);
    const rawOverview = (await orgStub.getOverview(caller)) as unknown as OrgOverview | null;
    const isGuest = isGuestCaller(caller);
    return {
      caller,
      rawOverview,
      templates: [],
      workspace,
      isOrgAdmin: Boolean(!isGuest && caller.member?.roles.includes("admin")),
      isGuest,
    };
  }

  const [caller, speculativeOverviewResult, workspace, loadedFeatured] = await Promise.all([
    resolveAuth(request, env, session),
    orgStub.getOverview({ uid: session.userId, isGuest: false, member: null }),
    memberStub.getWorkspaceState().catch(() => null),
    includeTemplates ? loadFeaturedTemplates(env) : Promise.resolve(null),
  ]);

  if (isGuestCaller(caller)) {
    const rawOverview = (await orgStub.getOverview(caller)) as unknown as OrgOverview | null;
    return {
      caller,
      rawOverview,
      templates: [],
      workspace,
      isOrgAdmin: false,
      isGuest: true,
    };
  }

  const rawOverview = speculativeOverviewResult as unknown as OrgOverview | null;
  const templates =
    includeTemplates && loadedFeatured
      ? combineLoadedTemplates(rawOverview?.templates ?? [], loadedFeatured)
      : [];

  return {
    caller,
    rawOverview,
    templates,
    workspace,
    isOrgAdmin: Boolean(caller.member?.roles.includes("admin")),
    isGuest: false,
  };
}

export function buildConsoleOverview(
  rawOverview: OrgOverview | null,
  templates: DatabaseTemplateInfo[],
  workspace: MemberWorkspaceState | null,
  siteCtx: { env: Pick<Env, "SITE_SUBDOMAIN_BASE" | "PUBLIC_ORIGIN">; origin: string },
  access?: { isOrgAdmin: boolean; isGuest: boolean },
): ConsoleOverview | null {
  if (!rawOverview) return null;
  const byDbId = new Map<string, MemberDatabaseState>(
    (workspace?.databases ?? []).map((entry) => [entry.databaseId, entry]),
  );
  const orgSlug = rawOverview.orgSlug ?? null;
  const siteSubdomainBase = normalizeSubdomainBase(siteCtx.env.SITE_SUBDOMAIN_BASE);
  return {
    orgId: rawOverview.orgId,
    name: rawOverview.name,
    orgSlug,
    siteSubdomainBase,
    ...(rawOverview.defaultDbAccess !== undefined
      ? { defaultDbAccess: rawOverview.defaultDbAccess }
      : {}),
    quota: {
      opsUsed: rawOverview.quota.opsUsed,
      opsLimit: rawOverview.quota.opsLimit,
    },
    databases: rawOverview.databases.map((db) => {
      const m = byDbId.get(db.id);
      const slug = db.slug ?? null;
      const hasSite = Boolean(db.hasSite);
      const siteRoute = db.siteRoute ?? null;
      const siteUrl = resolveDatabaseSiteUrl({
        origin: siteCtx.origin,
        subdomainBase: siteSubdomainBase,
        orgId: rawOverview.orgId,
        orgSlug,
        databaseId: db.id,
        databaseSlug: slug,
        siteRoute,
        hasSite,
      });
      return {
        id: db.id,
        name: db.name,
        slug,
        ownerId: db.ownerId,
        folderId: db.folderId ?? null,
        createdAt: db.createdAt,
        updatedAt: db.updatedAt ?? db.siteUpdatedAt ?? db.createdAt,
        lastEditedBy: db.lastEditedBy ?? null,
        lastEditSummary: db.lastEditSummary ?? null,
        hasSite,
        siteRoute,
        siteUrl,
        siteUpdatedAt: db.siteUpdatedAt ?? null,
        sitePreviewVersion: db.sitePreviewVersion ?? null,
        sitePreviewCached: Boolean(db.sitePreviewCached),
        starred: Boolean(m?.starred),
        starredAt: m?.starredAt ?? null,
        lastOpenedAt: m?.lastOpenedAt ?? null,
        lastOpenedSurface: m?.lastOpenedSurface ?? null,
        openCount: m?.openCount ?? 0,
        lastEditedByMeAt: m?.lastEditedAt ?? null,
        muted: Boolean(m?.muted),
      };
    }),
    folders: rawOverview.folders ?? [],
    templates,
    unreadInboxCount: workspace?.unreadCount ?? 0,
    inboxLastSeq: workspace?.inboxLastSeq ?? 0,
    ...(typeof rawOverview.eventsSeq === "number" ? { orgEventsSeq: rawOverview.eventsSeq } : {}),
    ...(typeof rawOverview.eventsEpoch === "string"
      ? { orgEventsEpoch: rawOverview.eventsEpoch }
      : {}),
    loadedAt: Date.now(),
    isOrgAdmin: Boolean(access?.isOrgAdmin),
    isGuest: Boolean(access?.isGuest),
  };
}
