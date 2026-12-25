import type { FlamingoBackend } from "@flamingo/commands";
import {
  FlamingoError,
  resolveOrgTheme,
  type AuthContext,
  type OrgOverview,
  type OrgThemeRecord,
} from "@flamingo/protocol";
import { gitRemoteUrlFor } from "../api/git-api.ts";
import { assertDatabaseGrant, assertOrgAdmin, auditActorFromAuth, orgMemberOnly } from "../auth.ts";
import { resolveDatabaseSiteUrl } from "../lib/site-url.ts";
import { describeOrgMembers } from "../org-members.ts";
import { rollbackDatabase } from "../rollback.ts";
import {
  authorizedCatalog,
  createDatabase,
  summarizeDatabase,
} from "../site-catalog.ts";
import type { BackendContext } from "./helpers.ts";

type OrgWorkspaceMethods = Pick<
  FlamingoBackend,
  | "assertOrgAdmin"
  | "orgOverview"
  | "orgMembers"
  | "teamsList"
  | "teamCreate"
  | "team"
  | "orgWorkspace"
  | "inboxQuery"
  | "inboxWatch"
  | "inboxNotify"
  | "inboxMarkRead"
  | "inboxArchive"
  | "workspaceSetStarred"
  | "workspaceSetMuted"
  | "orgAuditLog"
  | "orgThemeGet"
  | "orgThemeSet"
  | "siteCreate"
  | "siteUpdate"
  | "siteSummary"
  | "siteAuditLog"
  | "siteMove"
  | "siteMoveMany"
  | "folderCreate"
  | "folderRename"
  | "folderDelete"
  | "siteDelete"
  | "siteCheckpoint"
  | "siteRollback"
  | "siteGitStatus"
  | "siteBuilds"
  | "sitePublishBuild"
  | "usageReport"
>;

export function buildOrgWorkspaceBackend(ctx: BackendContext): OrgWorkspaceMethods {
  const {
    env,
    origin,
    source,
    siteSubdomainBase,
    orgStub,
    memberStub,
    dbStub,
    withSiteUrl,
    fetchDatabaseSlugContext,
  } = ctx;

  const manageTeams = async <T>(auth: AuthContext, change: (org: ReturnType<typeof orgStub>) => Promise<T>) => {
    await assertOrgAdmin(env, auth, "manage organization teams");
    return change(orgStub(auth));
  };

  return {
    assertOrgAdmin: (auth, action) => assertOrgAdmin(env, auth, action),
    orgOverview: async (auth) => {
      const raw = (await orgStub(auth).getOverview(auth)) as unknown as OrgOverview;
      const orgSlug = raw.orgSlug ?? null;
      return {
        ...raw,
        orgSlug,
        siteSubdomainBase,
        sites: raw.sites.map((site) => withSiteUrl(site, orgSlug)),
      };
    },
    orgMembers: (auth) => describeOrgMembers(env, origin, orgMemberOnly(auth)),
    teamsList: async (auth) => {
      const teams = await orgStub(auth).listTeams();
      if (!auth.isGuest) return teams;
      const mine = new Set(auth.teams?.map((team) => team.id));
      return teams.filter((team) => mine.has(team.id));
    },
    teamCreate: (auth, input) => manageTeams(auth, (org) => org.createTeam(input)),
    team: (auth, teamId) => {
      if (auth.isGuest && !auth.teams?.some((team) => team.id === teamId)) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Guests can only inspect teams they belong to.");
      }
      return {
        get: () => orgStub(auth).getTeam(teamId),
        update: (patch) => manageTeams(auth, (org) => org.updateTeam({ ...patch, teamId })),
        delete: () => manageTeams(auth, (org) => org.deleteTeam(teamId)),
        addMember: (userId, role) => manageTeams(auth, (org) => org.addTeamMember({ teamId, userId, role })),
        removeMember: (userId) => manageTeams(auth, (org) => org.removeTeamMember({ teamId, userId })),
        setMemberRole: (userId, role) => manageTeams(auth, (org) => org.setTeamMemberRole({ teamId, userId, role })),
      };
    },
    orgWorkspace: async (auth) => {
      const [rawOverview, ws] = await Promise.all([
        orgStub(auth).getOverview(auth),
        memberStub(auth).getWorkspaceState(),
      ]);
      const overview = rawOverview as unknown as OrgOverview;
      const bySiteId = new Map(ws.sites.map((entry) => [entry.siteId, entry]));
      const starred = overview.sites
        .filter((site) => bySiteId.get(site.id)?.starred)
        .map((site) => {
          const m = bySiteId.get(site.id)!;
          return {
            siteId: site.id,
            name: site.name,
            hasSite: Boolean(site.hasSite),
            starredAt: m.starredAt,
            lastOpenedAt: m.lastOpenedAt,
            updatedAt: site.updatedAt ?? site.siteUpdatedAt ?? site.createdAt,
          };
        })
        .sort((a, b) => (b.starredAt ?? "").localeCompare(a.starredAt ?? ""));
      const recentlyOpened = overview.sites
        .filter((site) => Boolean(bySiteId.get(site.id)?.lastOpenedAt))
        .map((site) => {
          const m = bySiteId.get(site.id)!;
          return {
            siteId: site.id,
            name: site.name,
            hasSite: Boolean(site.hasSite),
            lastOpenedAt: m.lastOpenedAt!,
            lastOpenedSurface: m.lastOpenedSurface,
            openCount: m.openCount,
          };
        })
        .sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))
        .slice(0, 25);
      const recentlyEdited = overview.sites
        .map((site) => {
          const m = bySiteId.get(site.id);
          return {
            siteId: site.id,
            name: site.name,
            hasSite: Boolean(site.hasSite),
            updatedAt: site.updatedAt ?? site.siteUpdatedAt ?? site.createdAt,
            lastEditSummary: site.lastEditSummary ?? null,
            lastEditedBy: site.lastEditedBy ?? null,
            editedByMeAt: m?.lastEditedAt ?? null,
          };
        })
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 25);
      return {
        orgId: auth.orgId,
        unreadCount: ws.unreadCount,
        starred,
        recentlyOpened,
        recentlyEdited,
      };
    },
    inboxQuery: (auth, input) => memberStub(auth).queryInbox(input),
    inboxWatch: (auth, input) => memberStub(auth).watchInbox(input),
    inboxNotify: async (auth, input) => {
      const targetUserId = input.recipientUserId ?? auth.uid;
      if (!targetUserId) {
        throw new FlamingoError("UNAUTHENTICATED", "Provide recipientUserId or authenticate as a user.");
      }
      if (input.recipientUserId && input.recipientUserId !== auth.uid) {
        await assertOrgAdmin(env, auth, "send inbox notifications to other organization members");
      }
      const siteMeta = input.siteId
        ? await orgStub(auth).getDatabaseMeta(input.siteId).catch(() => null)
        : null;
      return memberStub(auth, targetUserId).appendInboxEvent({
        kind: "notification",
        siteId: input.siteId ?? null,
        siteName: siteMeta?.name ?? null,
        title: input.title,
        body: input.body ?? null,
        href:
          input.href ??
          (input.siteId ? `/console/sites/${encodeURIComponent(input.siteId)}` : null),
        actor: auditActorFromAuth(auth, source),
        dedupeKey: input.dedupeKey ?? null,
        markRead: false,
      });
    },
    inboxMarkRead: (auth, input) =>
      memberStub(auth).markInboxRead({
        ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
        ...(input.upToSeq !== undefined ? { upToSeq: input.upToSeq } : {}),
        ...(input.all !== undefined ? { all: input.all } : {}),
        ...(input.unread !== undefined ? { unread: input.unread } : {}),
        ...(input.siteId !== undefined ? { siteId: input.siteId } : {}),
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
      }),
    inboxArchive: (auth, input) =>
      memberStub(auth).archiveInbox({
        ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
        ...(input.archived !== undefined ? { archived: input.archived } : {}),
        ...(input.allRead !== undefined ? { allRead: input.allRead } : {}),
        ...(input.siteId !== undefined ? { siteId: input.siteId } : {}),
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
      }),
    workspaceSetStarred: (auth, input) =>
      memberStub(auth).setDatabaseStarred(input.siteId, input.starred),
    workspaceSetMuted: (auth, input) =>
      memberStub(auth).setDatabaseMuted(input.siteId, input.muted),
    orgAuditLog: async (auth, input) => (await authorizedCatalog(env, auth, "org:read")).queryAuditLog(input),
    orgThemeGet: async (auth) => {
      const record = (await orgStub(auth).getOrgTheme()) as OrgThemeRecord | null;
      return resolveOrgTheme(record);
    },
    orgThemeSet: async (auth, input) => {
      await assertOrgAdmin(env, auth, "customize organization styling");
      const { record } = (await orgStub(auth).setOrgTheme(
        input.theme,
        auth.uid,
        auditActorFromAuth(auth, source),
      )) as {
        record: OrgThemeRecord | null;
        version: number;
      };
      return resolveOrgTheme(record);
    },
    siteCreate: async (auth, input) => {
      const member = orgMemberOnly(auth);
      const [created, orgSlug] = await Promise.all([
        createDatabase(env, member, input, source),
        orgStub(member).getOrgSlug().catch(() => null),
      ]);
      return withSiteUrl(created, orgSlug);
    },
    siteUpdate: async (auth, input) => {
      const org = await authorizedCatalog(env, auth, "site:manage", [input.siteId]);
      const [updated, orgSlug] = await Promise.all([
        org.updateDatabase({
          databaseId: input.siteId,
          name: input.name,
          slug: input.slug,
          actor: auditActorFromAuth(auth, source),
        }),
        org.getOrgSlug().catch(() => null),
      ]);
      return withSiteUrl(updated, orgSlug, input.slug !== undefined);
    },
    siteSummary: async (auth, input) => {
      const [summary, slugCtx, entryRoute] = await Promise.all([
        summarizeDatabase(env, auth, input.siteId),
        fetchDatabaseSlugContext(auth, input.siteId),
        dbStub(auth, input.siteId).siteEntryRoute(),
      ]);
      const siteUrl = resolveDatabaseSiteUrl({
        origin,
        subdomainBase: siteSubdomainBase,
        orgId: auth.orgId,
        orgSlug: slugCtx.orgSlug,
        databaseId: input.siteId,
        databaseSlug: slugCtx.databaseSlug,
        siteRoute: entryRoute,
        hasSite: entryRoute !== null,
      });
      const siteExtra = siteUrl ? { siteUrl } : {};
      return {
        ...summary,
        site: {
          ...summary.site,
          ...(slugCtx.databaseSlug ? { slug: slugCtx.databaseSlug } : {}),
          ...siteExtra,
        },
        ...siteExtra,
      };
    },
    siteAuditLog: (auth, { siteId, ...query }) =>
      dbStub(auth, siteId).queryAuditLog(auth, query),
    siteMove: async (auth, input) => {
      const org = await authorizedCatalog(env, auth, "site:manage", [input.siteId]);
      const [updated, orgSlug] = await Promise.all([
        org.moveDatabase({
          databaseId: input.siteId,
          folderId: input.folderId,
          actor: auditActorFromAuth(auth, source),
        }),
        org.getOrgSlug().catch(() => null),
      ]);
      return withSiteUrl(updated, orgSlug);
    },
    siteMoveMany: async (auth, input) => {
      const org = await authorizedCatalog(env, auth, "site:manage", input.siteIds);
      const [result, orgSlug] = await Promise.all([
        org.moveDatabases({
          databaseIds: input.siteIds,
          folderId: input.folderId,
          actor: auditActorFromAuth(auth, source),
        }),
        org.getOrgSlug().catch(() => null),
      ]);
      return {
        ...result,
        moved: result.moved.map((site) => withSiteUrl(site, orgSlug)),
      };
    },
    folderCreate: async (auth, input) =>
      (await authorizedCatalog(env, auth, "site:manage")).createFolder({ ...input, actor: auditActorFromAuth(auth, source) }),
    folderRename: async (auth, input) =>
      (await authorizedCatalog(env, auth, "site:manage")).renameFolder({ ...input, actor: auditActorFromAuth(auth, source) }),
    folderDelete: async (auth, input) =>
      (await authorizedCatalog(env, auth, "site:manage")).deleteFolder({ ...input, actor: auditActorFromAuth(auth, source) }),
    siteDelete: async (auth, input) => {
      const res = await (await authorizedCatalog(env, auth, "site:manage", [input.siteId])).deleteDatabase({
        databaseId: input.siteId,
        confirmDatabaseId: input.confirmSiteId,
        actor: auditActorFromAuth(auth, source),
      });
      return { deleted: res.deleted, siteId: res.databaseId };
    },
    siteCheckpoint: (auth, input) =>
      dbStub(auth, input.siteId).createCheckpoint(auth, input.label),
    siteRollback: (auth, input) => {
      assertDatabaseGrant(auth, input.siteId);
      return rollbackDatabase(env, auth, input.siteId, input.checkpointId);
    },
    siteGitStatus: async (auth, input) => {
      assertDatabaseGrant(auth, input.siteId);
      const status = await dbStub(auth, input.siteId).getGitStatus(auth);
      return {
        orgId: auth.orgId,
        siteId: input.siteId,
        gitUrl: gitRemoteUrlFor(origin, auth.orgId, input.siteId),
        head: status.head,
        refs: status.refs.map((r) => ({ name: r.name, oid: r.oid })),
        objectCount: status.objectCount,
        deploy: status.deploy,
      };
    },
    siteBuilds: async (auth, { siteId }) => {
      assertDatabaseGrant(auth, siteId);
      return dbStub(auth, siteId).listSiteBuilds(auth);
    },
    sitePublishBuild: async (auth, { siteId, buildId }) => {
      assertDatabaseGrant(auth, siteId);
      return dbStub(auth, siteId).publishKeptSiteBuild(auth, buildId);
    },
    usageReport: async (auth, { siteId }) => {
      const org = await authorizedCatalog(env, auth, "billing:read", siteId ? [siteId] : undefined);
      return org.getUsageReport({ siteId });
    },
  };
}
