import { type FlamingoBackend } from "@flamingo/commands";
import { preparePageExpression } from "./sites/page-expression.ts";
import { rollbackDatabase } from "./rollback.ts";
import {
  createId,
  doNames,
  FlamingoError,
  MAX_PROXY_ASSET_BYTES,
  MAX_QUERY_LIMIT,
  PROVIDER_CATALOG,
  type ProviderId,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  parseBindingDefinition,
  parseDocumentPath,
  resolveOrgTheme,
  type AuditSource,
  type AuthContext,
  type DatabaseMeta,
  type OrgOverview,
  type OrgThemeRecord,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { absolutizeAssetUrls } from "./asset-urls.ts";
import { normalizeSubdomainBase, resolveDatabaseSiteUrl } from "./lib/site-url.ts";
import {
  authorizedCatalog,
  assertDatabaseOwner,
  createDatabase,
  listVisibleTemplates,
  setDatabaseTemplate,
  summarizeDatabase,
} from "./templates.ts";
import { assertDatabaseGrant, assertOrgAdmin, orgMemberOnly, auditActorFromAuth } from "./auth.ts";
import { cloneDatabase } from "./copies.ts";
import { getEmbeddedDoc } from "./docs-bundle.ts";
import { readBoundedText } from "./http.ts";
import {
  installExtensionFromSource,
  listEffectiveExtensions,
  listOrgExtensions,
  parseFeaturedExtensions,
} from "./extensions.ts";
import { connectLink, inspectConnections, manageConnection, managerUrl } from "./sites/connections.ts";
import { API_OAUTH_CALLBACK_PATH, callInstalledApi } from "./sites/apis.ts";
import { PreviewBrowserService } from "./sites/browser-session.ts";
import { previewPage } from "./sites/preview.ts";
import { secretRequestUrl } from "./sites/secret-requests.ts";
import { bindingModule } from "@flamingo/core";
import { databaseCodeRunner, databaseCodeRuntime } from "./code/service.ts";
import { buildSyncCommands, mintSyncToken, resolveSyncEndpoint } from "./sync/token.ts";

const MAX_API_FETCH_BODY_BYTES = 64 * 1024;

const providerCategories: Record<ProviderId, string> = {
  github: "Development", "google-workspace": "Productivity", notion: "Productivity",
  slack: "Communication", linear: "Project management", stripe: "Payments",
  discord: "Communication", jira: "Project management", figma: "Design",
  openai: "AI", anthropic: "AI", cloudflare: "Developer", aws: "Developer", custom: "Custom",
};

/**
 * Flamingo's commands (`@flamingo/commands`) run against this Worker's Durable Objects.
 * `source` is the entrypoint the audit log records for each change.
 */
export function buildFlamingoBackend(env: Env, origin: string, source: AuditSource = "mcp", thread?: string | null): FlamingoBackend {
  const previewBrowser = new PreviewBrowserService(env, origin);
  const orgStub = (auth: AuthContext) =>
    env.ORG_DO.getByName(doNames.org(auth.orgId));
  const memberStub = (auth: AuthContext, userId?: string) => {
    const uid = userId ?? auth.uid;
    if (!uid) {
      throw new FlamingoError("UNAUTHENTICATED", "A signed-in user identity is required to access workspace state and inbox.");
    }
    return env.MEMBER_DO.getByName(doNames.member(auth.orgId, uid));
  };
  const dbStub = (auth: AuthContext, databaseId: string) => {
    // MCP authenticates once per request, without a database: check the grant per call.
    assertDatabaseGrant(auth, databaseId);
    return env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId));
  };

  const manageTeams = async <T>(auth: AuthContext, change: (org: ReturnType<typeof orgStub>) => Promise<T>) => {
    await assertOrgAdmin(env, auth, "manage organization teams");
    return change(orgStub(auth));
  };

  const siteSubdomainBase = normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE);
  const withSiteUrl = <T extends DatabaseMeta>(db: T, orgSlug: string | null, force = false): T => ({
    ...db,
    siteUrl: resolveDatabaseSiteUrl({
      origin,
      subdomainBase: siteSubdomainBase,
      orgId: db.orgId,
      orgSlug,
      databaseId: db.id,
      databaseSlug: db.slug,
      siteRoute: db.siteRoute,
      hasSite: Boolean(db.hasSite) || force,
    }),
  });

  const backend: FlamingoBackend = {
    assertOrgAdmin: (auth, action) => assertOrgAdmin(env, auth, action),
    orgConnections: async (auth) => ({
      url: managerUrl(origin, auth).href, callbackUrl: new URL(API_OAUTH_CALLBACK_PATH, origin).href,
      management: auth.scopes.includes("connections:manage") ? "connections_inspect" : "Sign in with flamingo login --connections or request connections:manage.",
    }),
    connectionsCatalog: async () => ({
      providers: PROVIDER_CATALOG.map(({ id, name, hosts, oauth, service, awsOidc, setup }) => ({
        id, name, category: providerCategories[id], hosts, docsUrls: setup,
        authModes: id === "custom" ? ["oauth2", "bearer", "basic", "header", "headers", "query"] : [
          ...(oauth ? ["oauth2"] : []), ...(service ? ["service"] : []), ...(awsOidc ? ["aws_oidc"] : []),
        ],
      })),
    }),
    connectionsInspect: (auth, section) => inspectConnections(env, origin, auth, section),
    connectionsManage: (auth, input) => manageConnection(env, origin, auth, input, source),
    connectionsConnect: (auth, input) => connectLink(env, origin, auth, input),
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
    inboxMarkRead: (auth, input) => memberStub(auth).markInboxRead(input),
    inboxArchive: (auth, input) => memberStub(auth).archiveInbox(input),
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
        orgStub(auth)
          .getDatabaseSlugContext(input.databaseId)
          .catch(() => ({ orgSlug: null, databaseSlug: null, template: null })),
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
    logsQuery: (auth, { databaseId, ...query }) => dbStub(auth, databaseId).queryLogs(auth, query),
    logsWatch: (auth, { databaseId, ...watch }) => dbStub(auth, databaseId).watchLogs(auth, watch),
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
    extensionsList: async (auth, input) => {
      const extensions = input.databaseId
        ? await listEffectiveExtensions(env, auth.orgId, input.databaseId)
        : await listOrgExtensions(env, auth.orgId);
      const agents = input.databaseId
        ? await dbStub(auth, input.databaseId).listActors(auth).catch(() => [])
        : undefined;
      return {
        extensions,
        featured: parseFeaturedExtensions(env),
        ...(agents ? { agents } : {}),
      };
    },
    extensionsInstall: (auth, input) =>
      installExtensionFromSource(env, auth, {
        scope: input.scope ?? (input.databaseId ? "database" : "org"),
        databaseId: input.databaseId,
        source: input.source,
        expectedSha256: input.sha256,
      }),
    extensionsRemove: async (auth, input) => {
      const scope = input.scope ?? (input.databaseId ? "database" : "org");
      if (scope === "org") {
        await assertOrgAdmin(env, auth, "remove organization-wide extensions");
        return orgStub(auth).removeExtension(input.extensionId);
      }
      if (!input.databaseId) {
        throw new FlamingoError("INVALID_QUERY", "databaseId is required when removing a database extension.");
      }
      return dbStub(auth, input.databaseId).removeExtension(auth, input.extensionId);
    },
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
    rulesGet: (auth, input) => dbStub(auth, input.databaseId).rulesGet(auth),
    rulesPlan: (auth, input) => dbStub(auth, input.databaseId).rulesPlan(auth, input.bundle),
    rulesApply: (auth, input) =>
      dbStub(auth, input.databaseId).rulesApply(auth, input.bundle, {
        idempotencyKey: input.idempotencyKey,
      }),
    rulesTest: (auth, { databaseId, ...input }) => dbStub(auth, databaseId).rulesTest(auth, input),
    rolesList: async (auth, input) => ({
      roles: await dbStub(auth, input.databaseId).listPrincipalRoles(auth),
    }),
    rolesSet: (auth, input) =>
      dbStub(auth, input.databaseId).setPrincipalRoles(auth, input.principalId, input.roles),
    securityAudit: (auth, input) => dbStub(auth, input.databaseId).securityAudit(auth),
    recordsGet: async (auth, input) => {
      const parsed = parseDocumentPath(input.path);
      const record = (await dbStub(auth, input.databaseId).getRecord(
        auth,
        parsed.documentPath,
      )) as RecordEnvelope | null;
      if (!record) {
        throw new FlamingoError("NOT_FOUND", `Record '${parsed.documentPath}' not found.`);
      }
      return absolutizeAssetUrls(record, origin);
    },
    recordsQuery: async (auth, input) =>
      absolutizeAssetUrls(await dbStub(auth, input.databaseId).queryRecords(auth, input.query), origin),
    recordsWatch: async (auth, input) =>
      absolutizeAssetUrls(await dbStub(auth, input.databaseId).watchRecords(auth, input.watch), origin),
    recordsMutate: async (auth, input) =>
      absolutizeAssetUrls(
        await dbStub(auth, input.databaseId).batch(auth, input.operations, {
          idempotencyKey: input.idempotencyKey,
          ignoreHtmlErrors: input.ignoreHtmlErrors,
        }),
        origin,
      ),
    views: (auth, databaseId) => {
      if (!thread || !auth.session) throw new FlamingoError("NOT_FOUND", "Start a session in this thread first.");
      const db = dbStub(auth, databaseId);
      return {
        open: async (route, name, control) => {
          const base = "/sites/" + encodeURIComponent(auth.orgId) + "/" + encodeURIComponent(databaseId);
          const url = new URL(base + route, origin);
          const { invitation, ...view } = await db.inviteView(auth, url.pathname.slice(base.length), name, control);
          url.hash = "flamingo-view=" + invitation;
          return { ...view, url: url.href };
        },
        list: () => db.listViews(auth),
        current: (name) => ({
          read: () => db.directView(auth, name, { action: "read" }),
          snapshot: () => db.directView(auth, name, { action: "snapshot" }),
          click: (target) => db.directView(auth, name, { ...target, action: "click" }),
          evaluate: (expression, timeoutMs, ref) => db.directView(auth, name, {
            action: "eval", expression: preparePageExpression(expression), timeoutMs, ref,
          }),
          edit: (edit) => db.directView(auth, name, { action: "edit", edit }),
          point: (target) => db.directView(auth, name, { ...target, action: "point" }),
        }),
      };
    },
    agentSessions: (auth, databaseId) => dbStub(auth, databaseId).listAgentSessions(auth),
    thread: (auth, databaseId) => {
      if (!thread) {
        throw new FlamingoError("INVALID_QUERY", "No harness thread detected.", {
          hint: "Set FLAMINGO_SESSION to a stable, unique name for this thread.",
        });
      }
      const db = dbStub(auth, databaseId);
      return {
        start: (name) => db.startThread(auth, thread, name),
        status: () => db.threadStatus(auth, thread),
        end: () => db.endThread(auth, thread),
      };
    },
    sessionsManage: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      switch (input.action) {
        case "create":
          return db.createSession(auth, {
            id: input.sessionId,
            agentId: input.agentId ?? auth.uid ?? createId("agent"),
            participants: input.participants ?? [],
            metadata: input.metadata ?? {},
          });
        case "get":
          if (!input.sessionId) {
            throw new FlamingoError("INVALID_QUERY", "sessionId is required for action='get'.");
          }
          return db.getSession(auth, input.sessionId);
        case "add_participant":
          if (!input.sessionId || !input.participantId) {
            throw new FlamingoError(
              "INVALID_QUERY",
              "sessionId and participantId are required for action='add_participant'.",
            );
          }
          return db.addSessionParticipant(auth, input.sessionId, input.participantId);
        case "remove_participant":
          if (!input.sessionId || !input.participantId) {
            throw new FlamingoError(
              "INVALID_QUERY",
              "sessionId and participantId are required for action='remove_participant'.",
            );
          }
          return db.removeSessionParticipant(auth, input.sessionId, input.participantId);
        case "close":
          if (!input.sessionId) {
            throw new FlamingoError("INVALID_QUERY", "sessionId is required for action='close'.");
          }
          return db.closeSession(auth, input.sessionId);
      }
    },
    assetsUpload: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      if (input.contentBase64 !== undefined && input.contentText !== undefined) {
        throw new FlamingoError("INVALID_QUERY", "Pass only one of 'contentText' or 'contentBase64', not both.");
      }
      if (input.contentText !== undefined) {
        const binary = new TextEncoder().encode(input.contentText);
        if (binary.byteLength >= MAX_PROXY_ASSET_BYTES) {
          throw new FlamingoError(
            "ASSET_TOO_LARGE",
            "Inline upload is limited to <1 MiB; omit contentText and pass sizeBytes to get an upload URL.",
          );
        }
        return db.uploadSmallAsset(auth, { filename: input.filename, mimeType: input.mimeType, bytes: binary });
      }
      if (input.contentBase64 !== undefined) {
        const binary = Uint8Array.from(atob(input.contentBase64), (c) => c.charCodeAt(0));
        if (binary.byteLength >= MAX_PROXY_ASSET_BYTES) {
          throw new FlamingoError(
            "ASSET_TOO_LARGE",
            "Inline upload is limited to <1 MiB; omit contentBase64 and pass sizeBytes to get an upload URL.",
          );
        }
        return db.uploadSmallAsset(auth, { filename: input.filename, mimeType: input.mimeType, bytes: binary });
      }
      if (!input.sizeBytes) {
        throw new FlamingoError(
          "INVALID_QUERY",
          "Provide contentText (<1 MiB), contentBase64 (<1 MiB), or sizeBytes for an upload intent.",
        );
      }
      return absolutizeAssetUrls(
        await db.createAssetIntent(auth, {
          filename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
        }),
        origin,
      );
    },
    assetsReadText: (auth, input) =>
      dbStub(auth, input.databaseId).readRecordAssetText(auth, {
        path: input.path,
        field: input.field ?? "asset",
        startLine: input.startLine,
        endLine: input.endLine,
        query: input.query,
        caseSensitive: input.caseSensitive,
      }),
    assetsEdit: (auth, input) =>
      dbStub(auth, input.databaseId).editRecordAsset(auth, {
        path: input.path,
        field: input.field ?? "asset",
        edits: input.edits,
        ifVersion: input.ifVersion,
        ignoreHtmlErrors: input.ignoreHtmlErrors,
      }),
    usageReport: async (auth, { databaseId }) => {
      const org = await authorizedCatalog(env, auth, "billing:read", databaseId ? [databaseId] : undefined);
      return org.getUsageReport({ databaseId });
    },
    apisList: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      // Workers RPC stub types cannot express `Record<string, unknown>` document data.
      const [installed, statuses] = await Promise.all([
        db.queryRecords(auth, {
          collection: RESERVED_APIS_COLLECTION,
          collectionGroup: false,
          recursive: false,
          limit: MAX_QUERY_LIMIT,
          explain: false,
        }) as Promise<QueryResponse>,
        db.listPageApis(auth),
      ]);
      return {
        callbackUrl: `${origin}${API_OAUTH_CALLBACK_PATH}`,
        apis: installed.records.map((r) => ({
          id: r.id,
          ...r.data,
          status: statuses.find((s) => s.id === r.id) ?? null,
        })),
      };
    },
    apisInstall: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      const path = `${RESERVED_APIS_COLLECTION}/${input.id}`;
      const data = input.api as unknown as Record<string, unknown>;
      const existing = (await db.getRecord(auth, path)) as RecordEnvelope | null;
      const record = (existing
        ? await db.updateRecord(auth, path, {
            // Replace the document: drop top-level fields the new definition omits.
            ...Object.fromEntries(Object.keys(existing.data).map((k) => [k, { $unset: true }])),
            ...data,
          })
        : await db.createRecord(auth, RESERVED_APIS_COLLECTION, data, { id: input.id })) as RecordEnvelope;
      const auth2 = input.api.auth;
      const unsetSecrets =
        auth2.type === "oauth2"
          ? auth2.clientSecret === null
            ? ["auth.clientSecret"]
            : []
          : auth2.type === "headers"
            ? [
                ...Object.entries(auth2.headers).filter(([, v]) => v === null).map(([k]) => `auth.headers.${k}`),
                ...Object.entries(auth2.query).filter(([, v]) => v === null).map(([k]) => `auth.query.${k}`),
              ]
            : [];
      return {
        id: record.id,
        path: record.path,
        api: record.data,
        unsetSecrets,
        ...(unsetSecrets.length > 0
          ? { next: `Call apis_manage({ action: 'request_secret', ... }) for each unset secret field (path '${record.path}').` }
          : {}),
        ...(auth2.type === "connection" ? {
          settingsUrl: `${origin}/settings/connections`,
          next: `Ask a maintainer to review and grant '${auth2.name}' at ${origin}/settings/connections.`,
        } : {}),
        ...(auth2.type === "oauth2" ? { callbackUrl: `${origin}${API_OAUTH_CALLBACK_PATH}` } : {}),
      };
    },
    apisRemove: async (auth, input) => {
      const res = await dbStub(auth, input.databaseId).deleteRecord(auth, `${RESERVED_APIS_COLLECTION}/${input.id}`);
      return { deleted: res.deleted, path: res.path };
    },
    apisFetch: async (auth, input) => {
      dbStub(auth, input.databaseId); // checks the database grant
      const res = await callInstalledApi(
        env,
        auth,
        { orgId: auth.orgId, databaseId: input.databaseId },
        new Request(input.url, {
          method: input.method,
          headers: input.headers,
          body: input.method === "GET" || input.method === "HEAD" ? undefined : input.body,
        }),
        input.api,
      );
      const { text, truncated } = await readBoundedText(res, MAX_API_FETCH_BODY_BYTES);
      return { status: res.status, headers: Object.fromEntries(res.headers), body: text, truncated };
    },
    codeExecute: (auth, input) => {
      assertDatabaseGrant(auth, input.databaseId);
      return databaseCodeRunner(env, origin, { orgId: auth.orgId, databaseId: input.databaseId }).execute(auth, input.code);
    },
    codeDescribe: (auth, input) => {
      assertDatabaseGrant(auth, input.databaseId);
      return databaseCodeRunner(env, origin, { orgId: auth.orgId, databaseId: input.databaseId }).describe(auth, input.name);
    },
    bindingsList: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      const records: RecordEnvelope[] = [];
      let cursor: string | null = null;
      do {
        // Workers RPC stub types cannot express `Record<string, unknown>` document data.
        const page = (await db.queryRecords(auth, {
          collection: RESERVED_BINDINGS_COLLECTION,
          collectionGroup: false,
          recursive: false,
          limit: MAX_QUERY_LIMIT,
          cursor,
          explain: false,
        })) as QueryResponse;
        records.push(...page.records);
        cursor = page.nextCursor;
      } while (cursor);
      return {
        bindings: records
          .map((r) => ({ ...parseBindingDefinition(r.id, r.data), name: r.id, version: r.version, updatedAt: r.updatedAt }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    },
    bindingsGet: async (auth, input) => {
      const record = (await dbStub(auth, input.databaseId).getRecord(
        auth,
        `${RESERVED_BINDINGS_COLLECTION}/${input.name}`,
      )) as RecordEnvelope | null;
      if (!record) {
        throw new FlamingoError("NOT_FOUND", `This database has no binding '${input.name}'.`, {
          hint: "List what env holds with code_describe({ databaseId }).",
        });
      }
      return { name: record.id, path: record.path, version: record.version, updatedAt: record.updatedAt, binding: record.data };
    },
    bindingsInstall: async (auth, input) => {
      const db = dbStub(auth, input.databaseId);
      const path = `${RESERVED_BINDINGS_COLLECTION}/${input.name}`;
      const data: Record<string, unknown> = parseBindingDefinition(input.name, input.binding);
      const existing = (await db.getRecord(auth, path)) as RecordEnvelope | null;
      const record = (existing
        ? await db.updateRecord(auth, path, {
            // Replace the definition: drop fields the new one omits.
            ...Object.fromEntries(Object.keys(existing.data).map((k) => [k, { $unset: true }])),
            ...data,
          })
        : await db.createRecord(auth, RESERVED_BINDINGS_COLLECTION, data, { id: input.name })) as RecordEnvelope;
      // Saving it compiled and loaded it already: this reads what that found about its declarations.
      const inspected = await databaseCodeRuntime(env, { orgId: auth.orgId, databaseId: input.databaseId }).inspect(
        await bindingModule(String(data.source)),
      );
      const typeWarnings = "typeWarnings" in inspected ? inspected.typeWarnings : [];
      return {
        name: record.id,
        path: record.path,
        version: record.version,
        ...(typeWarnings.length > 0
          ? {
              typeWarnings,
              hint: "code_describe shows these members as inferred or unknown: annotate their parameter and return types in the source, and install it again.",
            }
          : {}),
        next: `Use it as env.${record.id} in code_execute; let others use it with \`allow invoke\` on /flamingo:bindings/${record.id} in Security Rules.`,
      };
    },
    bindingsRemove: async (auth, input) => {
      const res = await dbStub(auth, input.databaseId).deleteRecord(auth, `${RESERVED_BINDINGS_COLLECTION}/${input.name}`);
      return { deleted: res.deleted, path: res.path };
    },
    secretsRequest: async (auth, input) => {
      const request = await dbStub(auth, input.databaseId).createSecretRequest(auth, {
        path: input.path,
        field: input.field,
        label: input.label,
      });
      return {
        ...request,
        url: secretRequestUrl(origin, auth.orgId, input.databaseId, request.id),
        expiresAt: new Date(request.expiresAt).toISOString(),
      };
    },
    projectSyncCommand: async (auth, input) => {
      const mode = input.mode ?? "readwrite";
      const scope = input.scope ?? "project";
      const [endpoint, { token, expiresAt }] = await Promise.all([
        resolveSyncEndpoint(env, origin),
        mintSyncToken(env, auth, { databaseId: input.databaseId, scope, mode, ttlSeconds: input.ttlSeconds }),
      ]);
      return buildSyncCommands({
        endpoint,
        token,
        scope,
        mode,
        databaseId: input.databaseId,
        expiresAt,
      });
    },
    pagesPreview: (auth, input) => previewPage(env, origin, auth, input),
    browserNavigate: (auth, input) => previewBrowser.navigate(auth, input),
    browserNavigateBack: (auth, input) => previewBrowser.navigateBack(auth, input),
    browserNavigateForward: (auth, input) => previewBrowser.navigateForward(auth, input),
    browserReload: (auth, input) => previewBrowser.reload(auth, input),
    browserSnapshot: (auth, input) => previewBrowser.snapshot(auth, input),
    browserClick: (auth, input) => previewBrowser.click(auth, input),
    browserHover: (auth, input) => previewBrowser.hover(auth, input),
    browserDrag: (auth, input) => previewBrowser.drag(auth, input),
    browserType: (auth, input) => previewBrowser.type(auth, input),
    browserFillForm: (auth, input) => previewBrowser.fillForm(auth, input),
    browserSelectOption: (auth, input) => previewBrowser.selectOption(auth, input),
    browserPressKey: (auth, input) => previewBrowser.pressKey(auth, input),
    browserMouseMoveXy: (auth, input) => previewBrowser.mouseMoveXy(auth, input),
    browserMouseClickXy: (auth, input) => previewBrowser.mouseClickXy(auth, input),
    browserMouseDragXy: (auth, input) => previewBrowser.mouseDragXy(auth, input),
    browserTakeScreenshot: (auth, input) => previewBrowser.takeScreenshot(auth, input),
    browserConsoleMessages: (auth, input) => previewBrowser.consoleMessages(auth, input),
    browserNetworkRequests: (auth, input) => previewBrowser.networkRequests(auth, input),
    browserEvaluate: (auth, input) => previewBrowser.evaluate(auth, {
      ...input, function: preparePageExpression(input.function),
    }),
    browserWaitFor: (auth, input) => previewBrowser.waitFor(auth, input),
    browserHandleDialog: (auth, input) => previewBrowser.handleDialog(auth, input),
    browserFileUpload: (auth, input) => previewBrowser.fileUpload(auth, input),
    browserResize: (auth, input) => previewBrowser.resize(auth, input),
    browserTabs: (auth, input) => previewBrowser.tabs(auth, input),
    browserSetRole: (auth, input) => previewBrowser.setRole(auth, input),
    browserClose: (auth, input) => previewBrowser.close(auth, input),
    docsGet: async (slug) => ({ slug, markdown: getEmbeddedDoc(slug) }),
  };
  return backend;
}

