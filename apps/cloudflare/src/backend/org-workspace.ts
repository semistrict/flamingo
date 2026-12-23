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
import { cloneDatabase } from "../copies.ts";
import { resolveDatabaseSiteUrl } from "../lib/site-url.ts";
import { rollbackDatabase } from "../rollback.ts";
import {
  assertDatabaseOwner,
  authorizedCatalog,
  createDatabase,
  listVisibleTemplates,
  setDatabaseTemplate,
  summarizeDatabase,
} from "../templates.ts";
import type { BackendContext } from "./helpers.ts";

type OrgWorkspaceMethods = Pick<
  FlamingoBackend,
  | "assertOrgAdmin"
  | "orgOverview"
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
  | "databaseCreate"
  | "databaseClone"
  | "databaseRename"
  | "databaseSetSlug"
  | "databaseUpdate"
  | "databaseSummary"
  | "databaseAuditLog"
  | "databaseMove"
  | "databaseMoveMany"
  | "folderCreate"
  | "folderRename"
  | "folderDelete"
  | "templatesList"
  | "databaseTemplateSet"
  | "databaseDelete"
  | "databaseCheckpoint"
  | "databaseRollback"
  | "databaseGitStatus"
  | "databaseRecordGitDeploy"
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
        databases: raw.databases.map((db) => withSiteUrl(db, orgSlug)),
      };
    },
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
      const byDbId = new Map(ws.databases.map((entry) => [entry.databaseId, entry]));
      const starred = overview.databases
        .filter((db) => byDbId.get(db.id)?.starred)
        .map((db) => {
          const m = byDbId.get(db.id)!;
          return {
            databaseId: db.id,
            name: db.name,
            hasSite: Boolean(db.hasSite),
            starredAt: m.starredAt,
            lastOpenedAt: m.lastOpenedAt,
            updatedAt: db.updatedAt ?? db.siteUpdatedAt ?? db.createdAt,
          };
        })
        .sort((a, b) => (b.starredAt ?? "").localeCompare(a.starredAt ?? ""));
      const recentlyOpened = overview.databases
        .filter((db) => Boolean(byDbId.get(db.id)?.lastOpenedAt))
        .map((db) => {
          const m = byDbId.get(db.id)!;
          return {
            databaseId: db.id,
            name: db.name,
            hasSite: Boolean(db.hasSite),
            lastOpenedAt: m.lastOpenedAt!,
            lastOpenedSurface: m.lastOpenedSurface,
            openCount: m.openCount,
          };
        })
        .sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))
        .slice(0, 25);
      const recentlyEdited = overview.databases
        .map((db) => {
          const m = byDbId.get(db.id);
          return {
            databaseId: db.id,
            name: db.name,
            hasSite: Boolean(db.hasSite),
            updatedAt: db.updatedAt ?? db.siteUpdatedAt ?? db.createdAt,
            lastEditSummary: db.lastEditSummary ?? null,
            lastEditedBy: db.lastEditedBy ?? null,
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
      const dbMeta = input.databaseId
        ? await orgStub(auth).getDatabaseMeta(input.databaseId).catch(() => null)
        : null;
      return memberStub(auth, targetUserId).appendInboxEvent({
        kind: "notification",
        databaseId: input.databaseId ?? null,
        databaseName: dbMeta?.name ?? null,
        title: input.title,
        body: input.body ?? null,
        href:
          input.href ??
          (input.databaseId ? `/databases/${encodeURIComponent(input.databaseId)}` : null),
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
        ...(input.databaseId !== undefined ? { databaseId: input.databaseId } : {}),
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
      }),
    inboxArchive: (auth, input) =>
      memberStub(auth).archiveInbox({
        ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
        ...(input.archived !== undefined ? { archived: input.archived } : {}),
        ...(input.allRead !== undefined ? { allRead: input.allRead } : {}),
        ...(input.databaseId !== undefined ? { databaseId: input.databaseId } : {}),
        ...(input.kinds !== undefined ? { kinds: input.kinds } : {}),
      }),
    workspaceSetStarred: (auth, input) =>
      memberStub(auth).setDatabaseStarred(input.databaseId, input.starred),
    workspaceSetMuted: (auth, input) =>
      memberStub(auth).setDatabaseMuted(input.databaseId, input.muted),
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
    databaseCreate: async (auth, input) => {
      const member = orgMemberOnly(auth);
      const [created, orgSlug] = await Promise.all([
        createDatabase(env, member, input, source),
        orgStub(member).getOrgSlug().catch(() => null),
      ]);
      return withSiteUrl(created, orgSlug);
    },
    databaseClone: async (auth, input) => {
      const member = orgMemberOnly(auth);
      const [cloned, orgSlug] = await Promise.all([
        cloneDatabase(env, member, input, source),
        orgStub(member).getOrgSlug().catch(() => null),
      ]);
      return { ...cloned, database: withSiteUrl(cloned.database, orgSlug) };
    },
    databaseRename: async (auth, input) => {
      const org = await authorizedCatalog(env, auth, "db:manage", [input.databaseId]);
      const [updated, orgSlug] = await Promise.all([
        org.renameDatabase({ ...input, actor: auditActorFromAuth(auth, source) }),
        org.getOrgSlug().catch(() => null),
      ]);
      return withSiteUrl(updated, orgSlug);
    },
    databaseSetSlug: async (auth, input) => {
      const org = await authorizedCatalog(env, auth, "db:manage", [input.databaseId]);
      const result = await org.setDatabaseSlug(input.databaseId, input.slug, {
        actor: auditActorFromAuth(auth, source),
      });
      return withSiteUrl({ ...result.database, slug: result.slug }, result.orgSlug, true);
    },
    databaseUpdate: async (auth, input) => {
      const org = await authorizedCatalog(env, auth, "db:manage", [input.databaseId]);
      const [updated, orgSlug] = await Promise.all([
        org.updateDatabase({ ...input, actor: auditActorFromAuth(auth, source) }),
        org.getOrgSlug().catch(() => null),
      ]);
      return withSiteUrl(updated, orgSlug, input.slug !== undefined);
    },
    databaseSummary: async (auth, input) => {
      const [summary, slugCtx] = await Promise.all([
        summarizeDatabase(env, auth, input.databaseId),
        fetchDatabaseSlugContext(auth, input.databaseId),
      ]);
      const hasSite = summary.pages.length > 0;
      const primaryRoute =
        summary.pages.find((p) => p.route === "/")?.route ?? summary.pages[0]?.route ?? null;
      const siteUrl = resolveDatabaseSiteUrl({
        origin,
        subdomainBase: siteSubdomainBase,
        orgId: auth.orgId,
        orgSlug: slugCtx.orgSlug,
        databaseId: input.databaseId,
        databaseSlug: slugCtx.databaseSlug,
        siteRoute: primaryRoute,
        hasSite,
      });
      const siteExtra = siteUrl ? { siteUrl } : {};
      return {
        ...summary,
        database: {
          ...summary.database,
          ...(slugCtx.databaseSlug ? { slug: slugCtx.databaseSlug } : {}),
          ...siteExtra,
        },
        ...siteExtra,
      };
    },
    databaseAuditLog: (auth, { databaseId, ...query }) =>
      dbStub(auth, databaseId).queryAuditLog(auth, query),
    databaseMove: async (auth, input) => {
      const org = await authorizedCatalog(env, auth, "db:manage", [input.databaseId]);
      const [updated, orgSlug] = await Promise.all([
        org.moveDatabase({ ...input, actor: auditActorFromAuth(auth, source) }),
        org.getOrgSlug().catch(() => null),
      ]);
      return withSiteUrl(updated, orgSlug);
    },
    databaseMoveMany: async (auth, input) => {
      const org = await authorizedCatalog(env, auth, "db:manage", input.databaseIds);
      const [result, orgSlug] = await Promise.all([
        org.moveDatabases({ ...input, actor: auditActorFromAuth(auth, source) }),
        org.getOrgSlug().catch(() => null),
      ]);
      return {
        ...result,
        moved: result.moved.map((db) => withSiteUrl(db, orgSlug)),
      };
    },
    folderCreate: async (auth, input) =>
      (await authorizedCatalog(env, auth, "db:manage")).createFolder({ ...input, actor: auditActorFromAuth(auth, source) }),
    folderRename: async (auth, input) =>
      (await authorizedCatalog(env, auth, "db:manage")).renameFolder({ ...input, actor: auditActorFromAuth(auth, source) }),
    folderDelete: async (auth, input) =>
      (await authorizedCatalog(env, auth, "db:manage")).deleteFolder({ ...input, actor: auditActorFromAuth(auth, source) }),
    templatesList: (auth) => listVisibleTemplates(env, orgMemberOnly(auth).orgId),
    databaseTemplateSet: async (auth, input) => {
      await assertDatabaseOwner(env, orgMemberOnly(auth), input.databaseId);
      return setDatabaseTemplate(
        env,
        auth.orgId,
        input.databaseId,
        input.template,
        undefined,
        auditActorFromAuth(auth, source),
      );
    },
    databaseDelete: async (auth, input) =>
      (await authorizedCatalog(env, auth, "db:manage", [input.databaseId])).deleteDatabase({ ...input, actor: auditActorFromAuth(auth, source) }),
    databaseCheckpoint: (auth, input) =>
      dbStub(auth, input.databaseId).createCheckpoint(auth, input.label),
    databaseRollback: (auth, input) => {
      assertDatabaseGrant(auth, input.databaseId);
      return rollbackDatabase(env, auth, input.databaseId, input.checkpointId);
    },
    databaseGitStatus: async (auth, input) => {
      assertDatabaseGrant(auth, input.databaseId);
      const status = await dbStub(auth, input.databaseId).getGitStatus(auth);
      return {
        orgId: auth.orgId,
        databaseId: input.databaseId,
        gitUrl: gitRemoteUrlFor(origin, auth.orgId, input.databaseId),
        head: status.head,
        refs: status.refs.map((r) => ({ name: r.name, oid: r.oid })),
        objectCount: status.objectCount,
        deploy: status.deploy
          ? {
              commit: status.deploy.commit,
              ref: status.deploy.ref,
              deployedAt: status.deploy.deployedAt,
              deployedBy: status.deploy.deployedBy,
            }
          : null,
      };
    },
    databaseRecordGitDeploy: async (auth, input) => {
      assertDatabaseGrant(auth, input.databaseId);
      const deploy = await dbStub(auth, input.databaseId).recordGitDeploy(auth, {
        commit: input.commit,
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.force !== undefined ? { force: input.force } : {}),
      });
      return {
        commit: deploy.commit,
        ref: deploy.ref,
        deployedAt: deploy.deployedAt,
        deployedBy: deploy.deployedBy,
      };
    },
    usageReport: async (auth, { databaseId }) => {
      const org = await authorizedCatalog(env, auth, "billing:read", databaseId ? [databaseId] : undefined);
      return org.getUsageReport({ databaseId });
    },
  };
}
