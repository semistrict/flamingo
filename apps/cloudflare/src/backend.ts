import {
  type CommentAuthorSummary,
  type CommentReplyItem,
  type CommentThreadItem,
  type CommentsManageInput,
  type CommentsManageResult,
  type FlamingoBackend,
  type PageManageItem,
  type PagesManageInput,
  type PagesManageResult,
} from "@flamingo/commands";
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
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  parseBindingDefinition,
  parseDocumentPath,
  resolveOrgTheme,
  slugifyMentionHandle,
  toFlamingoError,
  type AuditSource,
  type AuthContext,
  type DatabaseMeta,
  type OrgOverview,
  type OrgThemeRecord,
  type PageThemeMode,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { absolutizeAssetUrls } from "./asset-urls.ts";
import { formatSiteUrl, normalizeSubdomainBase, resolveDatabaseSiteUrl } from "./lib/site-url.ts";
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
import { connectLink, inspectConnections, manageConnection, managerUrl } from "./sites/connections.ts";
import { API_OAUTH_CALLBACK_PATH, callInstalledApi } from "./sites/apis.ts";
import { PreviewBrowserService } from "./sites/browser-session.ts";
import { previewPage } from "./sites/preview.ts";
import { secretRequestUrl } from "./sites/secret-requests.ts";
import { bindingModule } from "@flamingo/core";
import { databaseCodeRunner, databaseCodeRuntime } from "./code/service.ts";
import { normalizePageRoute, validateSafePageRoute } from "./dos/database-page-slugs.ts";

const MAX_API_FETCH_BODY_BYTES = 64 * 1024;

const providerCategories: Record<ProviderId, string> = {
  github: "Development", "google-workspace": "Productivity", notion: "Productivity",
  slack: "Communication", linear: "Project management", stripe: "Payments",
  discord: "Communication", jira: "Project management", figma: "Design",
  openai: "AI", anthropic: "AI", cloudflare: "Developer", aws: "Developer", custom: "Custom",
};

function normalizePageSlug(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\/+|\/+$/g, "");
}

function resolvePageRoute(data: Record<string, unknown>): string {
  if (typeof data.route === "string" && data.route.trim()) {
    return normalizePageRoute(data.route);
  }
  if (typeof data.slug === "string" && data.slug.trim()) {
    return `/${normalizePageSlug(data.slug)}`;
  }
  return "/";
}

function toPageManageItem(
  record: RecordEnvelope,
  url: string | null,
  includeBody: boolean,
  explicitAliases?: readonly string[],
): PageManageItem {
  const data = record.data;
  const route = resolvePageRoute(data);
  const title = typeof data.title === "string" && data.title.trim() ? data.title : undefined;
  const slug = typeof data.slug === "string" && data.slug.trim() ? data.slug : undefined;
  const aliases = explicitAliases ? [...explicitAliases] : [];
  const assetObj =
    data.asset && typeof data.asset === "object" && !Array.isArray(data.asset)
      ? (data.asset as { $asset?: unknown; sizeBytes?: unknown; mimeType?: unknown })
      : null;
  const assetId = typeof assetObj?.$asset === "string" ? assetObj.$asset : undefined;
  const contentType =
    typeof data.contentType === "string" && data.contentType.trim()
      ? data.contentType
      : typeof assetObj?.mimeType === "string" && assetObj.mimeType.trim()
        ? assetObj.mimeType
        : "text/html; charset=utf-8";
  const body = typeof data.body === "string" ? data.body : undefined;
  const storage: "inline" | "asset" = assetId ? "asset" : "inline";
  const sizeBytes = assetId
    ? typeof assetObj?.sizeBytes === "number"
      ? assetObj.sizeBytes
      : null
    : body !== undefined
      ? new TextEncoder().encode(body).byteLength
      : null;
  const theme: PageThemeMode =
    data.theme === "flamingo" || data.theme === "none" ? data.theme : "inherit";
  const cacheControl =
    typeof data.cacheControl === "string" && data.cacheControl.trim() ? data.cacheControl : undefined;

  return {
    id: record.id,
    route,
    ...(title !== undefined ? { title } : {}),
    ...(slug !== undefined ? { slug } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    url,
    contentType,
    storage,
    sizeBytes,
    ...(assetId !== undefined ? { assetId } : {}),
    spaFallback: data.spaFallback === true,
    hideChrome: data.hideChrome === true,
    theme,
    ...(cacheControl !== undefined ? { cacheControl } : {}),
    version: record.version,
    updatedAt: record.updatedAt,
    ...(includeBody && body !== undefined ? { body } : {}),
  };
}

async function listAllPageRecords(
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>,
  auth: AuthContext,
): Promise<RecordEnvelope[]> {
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    // Workers RPC stub types cannot express `Record<string, unknown>` document data.
    const page = (await db.queryRecords(auth, {
      collection: RESERVED_PAGES_COLLECTION,
      collectionGroup: false,
      recursive: false,
      limit: MAX_QUERY_LIMIT,
      cursor,
      explain: false,
    })) as QueryResponse;
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

async function findPageRecord(
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>,
  auth: AuthContext,
  locator: { id?: string; route?: string; slug?: string },
): Promise<RecordEnvelope> {
  const hint = "Call pages_manage({ databaseId, action: 'list' }) to see available pages.";
  if (locator.id) {
    const record = (await db.getRecord(
      auth,
      `${RESERVED_PAGES_COLLECTION}/${locator.id}`,
    )) as RecordEnvelope | null;
    if (!record) {
      throw new FlamingoError("NOT_FOUND", `Page '${locator.id}' not found.`, { hint });
    }
    return record;
  }
  const records = await listAllPageRecords(db, auth);
  if (locator.slug) {
    const targetSlug = normalizePageSlug(locator.slug);
    const targetRoute = `/${targetSlug}`;
    const matched =
      records.find((r) => typeof r.data.slug === "string" && normalizePageSlug(r.data.slug) === targetSlug) ??
      records.find((r) => typeof r.data.route === "string" && normalizePageRoute(r.data.route) === targetRoute);
    if (!matched) {
      throw new FlamingoError("NOT_FOUND", `No page with slug '${locator.slug}' found.`, { hint });
    }
    return matched;
  }
  if (locator.route) {
    const targetRoute = normalizePageRoute(locator.route);
    const matched =
      records.find((r) => typeof r.data.route === "string" && normalizePageRoute(r.data.route) === targetRoute) ??
      (targetRoute === "/"
        ? records.find(
            (r) => typeof r.data.route === "string" && normalizePageRoute(r.data.route) === "/index.html",
          )
        : undefined);
    if (!matched) {
      throw new FlamingoError("NOT_FOUND", `No page at route '${targetRoute}' found.`, { hint });
    }
    return matched;
  }
  throw new FlamingoError("INVALID_QUERY", "Provide at least one of id, route, or slug to locate a page.");
}

const SAFE_COMMENT_ROUTE_RE = /^\/[A-Za-z0-9._~/-]*$/;
const COMMENT_REPLY_COL_RE = new RegExp(`^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/replies$`);
const COMMENT_THREAD_REACTION_COL_RE = new RegExp(`^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/reactions$`);
const COMMENT_REPLY_REACTION_COL_RE = new RegExp(`^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/replies/([^/]+)/reactions$`);

function normalizeCommentRoute(raw: string): string {
  const normalized = normalizePageRoute(raw);
  if (!SAFE_COMMENT_ROUTE_RE.test(normalized) || normalized.includes("..") || normalized.includes("//")) {
    throw new FlamingoError("INVALID_QUERY", `Invalid comment route '${raw}'.`, {
      hint: "Provide a clean site path like '/' or '/dashboard'.",
    });
  }
  return normalized;
}

function extractCommentMentions(body: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9_.-]{0,47})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    found.add(slugifyMentionHandle(m[1]!));
  }
  return [...found];
}

function toCommentAuthorSummary(raw: unknown): CommentAuthorSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const summary: CommentAuthorSummary = {};
  if (typeof obj.id === "string" && obj.id) summary.id = obj.id;
  if (typeof obj.name === "string" && obj.name) summary.name = obj.name;
  if (typeof obj.handle === "string" && obj.handle) summary.handle = obj.handle;
  if (typeof obj.type === "string" && obj.type) summary.type = obj.type;
  if (typeof obj.agentName === "string" && obj.agentName) {
    summary.agentName = obj.agentName;
  } else if (obj.agentName === null) {
    summary.agentName = null;
  }
  if (typeof obj.isOwner === "boolean") summary.isOwner = obj.isOwner;
  return Object.keys(summary).length > 0 ? summary : null;
}

function extractCommentTimestamp(raw: unknown): string | null {
  if (typeof raw === "string" && raw.trim()) return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const ts = (raw as { $ts?: unknown }).$ts;
    if (typeof ts === "string" && ts.trim()) return ts;
  }
  return null;
}

function aggregateCommentReactions(records: readonly RecordEnvelope[]): Record<string, string[]> {
  const byEmoji = new Map<string, Set<string>>();
  for (const rec of records) {
    const emojis = Array.isArray(rec.data.emojis)
      ? rec.data.emojis.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : [];
    for (const emoji of emojis) {
      let users = byEmoji.get(emoji);
      if (!users) {
        users = new Set();
        byEmoji.set(emoji, users);
      }
      users.add(rec.id);
    }
  }
  const out: Record<string, string[]> = {};
  for (const [emoji, users] of byEmoji.entries()) {
    out[emoji] = [...users];
  }
  return out;
}

function toCommentReplyItem(
  record: RecordEnvelope,
  reactionRecords: readonly RecordEnvelope[] = [],
): CommentReplyItem {
  return {
    id: record.id,
    body: typeof record.data.body === "string" ? record.data.body : "",
    author: toCommentAuthorSummary(record.data.author),
    reactions: aggregateCommentReactions(reactionRecords),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toCommentThreadItem(
  record: RecordEnvelope,
  opts: {
    url: string | null;
    replyCount: number;
    replies?: CommentReplyItem[];
    reactions?: Record<string, string[]>;
  },
): CommentThreadItem {
  const route =
    typeof record.data.route === "string" && record.data.route.trim()
      ? normalizePageRoute(record.data.route)
      : "/";
  const status: "open" | "resolved" = record.data.status === "resolved" ? "resolved" : "open";
  const anchor =
    record.data.anchor && typeof record.data.anchor === "object" && !Array.isArray(record.data.anchor)
      ? (record.data.anchor as Record<string, unknown>)
      : null;
  return {
    id: record.id,
    route,
    url: opts.url,
    status,
    body: typeof record.data.body === "string" ? record.data.body : "",
    anchor,
    author: toCommentAuthorSummary(record.data.author),
    resolvedBy: toCommentAuthorSummary(record.data.resolvedBy),
    resolvedAt: extractCommentTimestamp(record.data.resolvedAt),
    replyCount: opts.replyCount,
    ...(opts.replies !== undefined ? { replies: opts.replies } : {}),
    ...(opts.reactions !== undefined ? { reactions: opts.reactions } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function matchesCommentMention(record: RecordEnvelope, rawMention: string): boolean {
  const needleRaw = rawMention.trim().replace(/^@+/, "").toLowerCase();
  if (!needleRaw) return false;
  const needleSlug = slugifyMentionHandle(needleRaw);
  if (Array.isArray(record.data.mentions)) {
    for (const entry of record.data.mentions) {
      if (typeof entry !== "string") continue;
      const clean = entry.trim().replace(/^@+/, "").toLowerCase();
      if (clean === needleRaw || slugifyMentionHandle(clean) === needleSlug) return true;
    }
  }
  if (typeof record.data.body === "string") {
    const bodyMentions = extractCommentMentions(record.data.body);
    if (bodyMentions.some((m) => m === needleRaw || m === needleSlug)) return true;
  }
  return false;
}

async function listAllCommentRecords(
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>,
  auth: AuthContext,
  collection: string,
  opts: { recursive: boolean; where?: Record<string, unknown> },
): Promise<RecordEnvelope[]> {
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    // Workers RPC stub types cannot express `Record<string, unknown>` document data.
    const page = (await db.queryRecords(auth, {
      collection,
      collectionGroup: false,
      recursive: opts.recursive,
      ...(opts.where ? { where: opts.where } : {}),
      limit: MAX_QUERY_LIMIT,
      cursor,
      explain: false,
    })) as QueryResponse;
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

async function deleteCommentSubrecords(
  db: ReturnType<Env["DATABASE_DO"]["getByName"]>,
  auth: AuthContext,
  records: readonly RecordEnvelope[],
): Promise<number> {
  if (records.length === 0) return 0;
  let deleted = 0;
  const BATCH_SIZE = 100;
  for (let i = 0; i < records.length; i += BATCH_SIZE) {
    const chunk = records.slice(i, i + BATCH_SIZE);
    try {
      await db.batch(
        auth,
        chunk.map((rec) => ({ op: "delete" as const, path: rec.path })),
      );
      deleted += chunk.length;
    } catch (err) {
      const flg = toFlamingoError(err);
      if (flg.code !== "RULE_DENIED" && flg.code !== "NOT_FOUND") {
        throw err;
      }
      // Non-owner author deleting a thread containing another member's replies/reactions:
      // clean up only the child records this caller owns.
      const ownChunk = auth.uid
        ? chunk.filter((rec) =>
            rec.collection.endsWith("/reactions") ? rec.id === auth.uid : rec.ownerId === auth.uid,
          )
        : [];
      if (ownChunk.length > 0) {
        try {
          await db.batch(
            auth,
            ownChunk.map((rec) => ({ op: "delete" as const, path: rec.path })),
          );
          deleted += ownChunk.length;
        } catch {
          // Best-effort cleanup after parent deletion already succeeded.
        }
      }
    }
  }
  return deleted;
}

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
    pagesManage: async (auth, input: PagesManageInput): Promise<PagesManageResult> => {
      const db = dbStub(auth, input.databaseId);
      const fetchSlugContext = () =>
        orgStub(auth)
          .getDatabaseSlugContext(input.databaseId)
          .catch(() => ({ orgSlug: null, databaseSlug: null, template: null }));
      const pageUrlFor = (
        slugCtx: { orgSlug: string | null; databaseSlug: string | null },
        route: string,
      ): string =>
        formatSiteUrl(env, {
          origin,
          orgId: auth.orgId,
          orgSlug: slugCtx.orgSlug,
          databaseId: input.databaseId,
          dbSlug: slugCtx.databaseSlug,
          route: route === "/index.html" ? "/" : route,
        });

      switch (input.action) {
        case "list": {
          const [records, aliasesByPage, slugCtx] = await Promise.all([
            listAllPageRecords(db, auth),
            db.listPageSlugAliases(auth).catch(() => ({} as Record<string, string[]>)),
            fetchSlugContext(),
          ]);
          const pages = records
            .map((record) => {
              const route = resolvePageRoute(record.data);
              return toPageManageItem(record, pageUrlFor(slugCtx, route), false, aliasesByPage[record.id]);
            })
            .sort((a, b) => {
              const aRoot = a.route === "/" || a.route === "/index.html" ? 0 : 1;
              const bRoot = b.route === "/" || b.route === "/index.html" ? 0 : 1;
              if (aRoot !== bRoot) return aRoot - bRoot;
              return a.route.localeCompare(b.route) || a.id.localeCompare(b.id);
            });
          const primaryRoute =
            pages.find((p) => p.route === "/" || p.route === "/index.html")?.route ?? pages[0]?.route ?? null;
          const siteUrl = primaryRoute ? pageUrlFor(slugCtx, primaryRoute) : null;
          return { action: "list", databaseId: input.databaseId, siteUrl, pages };
        }
        case "get": {
          let record: RecordEnvelope;
          let aliasesByPage: Record<string, string[]>;
          let slugCtx: { orgSlug: string | null; databaseSlug: string | null };
          if (input.id) {
            [record, aliasesByPage, slugCtx] = await Promise.all([
              findPageRecord(db, auth, { id: input.id }),
              db.listPageSlugAliases(auth, input.id).catch(() => ({} as Record<string, string[]>)),
              fetchSlugContext(),
            ]);
          } else {
            [record, slugCtx] = await Promise.all([
              findPageRecord(db, auth, { route: input.route, slug: input.slug }),
              fetchSlugContext(),
            ]);
            aliasesByPage = await db.listPageSlugAliases(auth, record.id).catch(() => ({} as Record<string, string[]>));
          }
          const url = pageUrlFor(slugCtx, resolvePageRoute(record.data));
          return {
            action: "get",
            databaseId: input.databaseId,
            page: toPageManageItem(record, url, true, aliasesByPage[record.id]),
            url,
          };
        }
        case "create": {
          const data: Record<string, unknown> = {};
          if (input.title !== undefined) data.title = input.title;
          if (input.slug !== undefined) data.slug = input.slug.trim();
          if (input.route !== undefined) data.route = validateSafePageRoute(input.route);
          if (input.body !== undefined) {
            data.body = input.body;
          } else if (input.assetId !== undefined) {
            data.asset = { $asset: input.assetId };
          }
          const contentType = input.contentType ?? (input.body !== undefined ? "text/html; charset=utf-8" : undefined);
          if (contentType !== undefined) data.contentType = contentType;
          if (input.cacheControl !== undefined) data.cacheControl = input.cacheControl;
          if (input.spaFallback !== undefined) data.spaFallback = input.spaFallback;
          if (input.hideChrome !== undefined) data.hideChrome = input.hideChrome;
          if (input.theme !== undefined) data.theme = input.theme;

          const [created, slugCtx] = await Promise.all([
            db.createRecord(auth, RESERVED_PAGES_COLLECTION, data, {
              ...(input.id !== undefined ? { id: input.id } : {}),
              ...(input.ignoreHtmlErrors !== undefined ? { ignoreHtmlErrors: input.ignoreHtmlErrors } : {}),
            }) as Promise<RecordEnvelope>,
            fetchSlugContext(),
          ]);
          const url = pageUrlFor(slugCtx, resolvePageRoute(created.data));
          return {
            action: "create",
            databaseId: input.databaseId,
            page: toPageManageItem(created, url, false),
            url,
          };
        }
        case "update": {
          const patch: Record<string, unknown> = {};
          if (input.title !== undefined) patch.title = input.title === null ? { $unset: true } : input.title;
          if (input.slug !== undefined) patch.slug = input.slug === null ? { $unset: true } : input.slug.trim();
          if (input.route !== undefined) patch.route = validateSafePageRoute(input.route);
          if (input.body !== undefined) {
            patch.body = input.body;
            patch.asset = { $unset: true };
          } else if (input.assetId !== undefined) {
            patch.asset = { $asset: input.assetId };
            patch.body = { $unset: true };
          }
          if (input.contentType !== undefined) patch.contentType = input.contentType;
          if (input.cacheControl !== undefined) patch.cacheControl = input.cacheControl;
          if (input.spaFallback !== undefined) patch.spaFallback = input.spaFallback;
          if (input.hideChrome !== undefined) patch.hideChrome = input.hideChrome;
          if (input.theme !== undefined) patch.theme = input.theme;

          const updateOpts = {
            ...(input.ifVersion !== undefined ? { ifVersion: input.ifVersion } : {}),
            ...(input.ignoreHtmlErrors !== undefined ? { ignoreHtmlErrors: input.ignoreHtmlErrors } : {}),
          };

          let updated: RecordEnvelope;
          let slugCtx: { orgSlug: string | null; databaseSlug: string | null };
          if (input.id) {
            [updated, slugCtx] = await Promise.all([
              db.updateRecord(auth, `${RESERVED_PAGES_COLLECTION}/${input.id}`, patch, updateOpts) as Promise<RecordEnvelope>,
              fetchSlugContext(),
            ]);
          } else {
            const [existing, resolvedSlugCtx] = await Promise.all([
              findPageRecord(db, auth, { route: input.targetRoute, slug: input.targetSlug }),
              fetchSlugContext(),
            ]);
            slugCtx = resolvedSlugCtx;
            updated = (await db.updateRecord(auth, existing.path, patch, updateOpts)) as RecordEnvelope;
          }
          const [aliasesByPage, url] = await Promise.all([
            db.listPageSlugAliases(auth, updated.id).catch(() => ({} as Record<string, string[]>)),
            Promise.resolve(pageUrlFor(slugCtx, resolvePageRoute(updated.data))),
          ]);
          return {
            action: "update",
            databaseId: input.databaseId,
            page: toPageManageItem(updated, url, false, aliasesByPage[updated.id]),
            url,
          };
        }
        case "delete": {
          const existing = await findPageRecord(db, auth, { id: input.id, route: input.route, slug: input.slug });
          await db.deleteRecord(auth, existing.path);
          return {
            action: "delete",
            databaseId: input.databaseId,
            deleted: true,
            id: existing.id,
            route: resolvePageRoute(existing.data),
          };
        }
      }
    },
    commentsManage: async (auth, input: CommentsManageInput): Promise<CommentsManageResult> => {
      const db = dbStub(auth, input.databaseId);
      const fetchSlugContext = () =>
        orgStub(auth)
          .getDatabaseSlugContext(input.databaseId)
          .catch(() => ({ orgSlug: null, databaseSlug: null, template: null }));
      const commentUrlFor = (
        slugCtx: { orgSlug: string | null; databaseSlug: string | null },
        route: string,
      ): string =>
        formatSiteUrl(env, {
          origin,
          orgId: auth.orgId,
          orgSlug: slugCtx.orgSlug,
          databaseId: input.databaseId,
          dbSlug: slugCtx.databaseSlug,
          route: route === "/index.html" ? "/" : route,
        });

      switch (input.action) {
        case "list": {
          const statusFilter = input.status ?? "open";
          const routeFilter = input.route !== undefined ? normalizeCommentRoute(input.route) : null;
          const mentionFilter = input.mention?.trim() ? input.mention.trim().replace(/^@+/, "") : null;
          const limit = input.limit ?? 50;

          const threadRecords: RecordEnvelope[] = [];
          const repliesByThread = new Map<string, RecordEnvelope[]>();
          const reactionsByThread = new Map<string, RecordEnvelope[]>();
          let slugCtx: { orgSlug: string | null; databaseSlug: string | null };

          if (routeFilter === null) {
            const [allRecords, resolvedSlugCtx] = await Promise.all([
              listAllCommentRecords(db, auth, RESERVED_COMMENTS_COLLECTION, { recursive: true }),
              fetchSlugContext(),
            ]);
            slugCtx = resolvedSlugCtx;
            for (const rec of allRecords) {
              if (rec.collection === RESERVED_COMMENTS_COLLECTION) {
                threadRecords.push(rec);
                continue;
              }
              const rm = COMMENT_REPLY_COL_RE.exec(rec.collection);
              if (rm) {
                const list = repliesByThread.get(rm[1]!) ?? [];
                list.push(rec);
                repliesByThread.set(rm[1]!, list);
                continue;
              }
              const trm = COMMENT_THREAD_REACTION_COL_RE.exec(rec.collection);
              if (trm) {
                const list = reactionsByThread.get(trm[1]!) ?? [];
                list.push(rec);
                reactionsByThread.set(trm[1]!, list);
              }
            }
          } else {
            const [matchedThreads, resolvedSlugCtx] = await Promise.all([
              listAllCommentRecords(db, auth, RESERVED_COMMENTS_COLLECTION, {
                recursive: false,
                where: { route: routeFilter },
              }),
              fetchSlugContext(),
            ]);
            slugCtx = resolvedSlugCtx;
            const statusMatched = matchedThreads.filter((rec) => {
              const st = rec.data.status === "resolved" ? "resolved" : "open";
              return statusFilter === "all" || st === statusFilter;
            });
            threadRecords.push(...statusMatched);
            if (statusMatched.length > 0) {
              const subResults = await Promise.all(
                statusMatched.map(async (t) => {
                  const [replies, reactions] = await Promise.all([
                    listAllCommentRecords(db, auth, `${RESERVED_COMMENTS_COLLECTION}/${t.id}/replies`, {
                      recursive: false,
                    }),
                    listAllCommentRecords(db, auth, `${RESERVED_COMMENTS_COLLECTION}/${t.id}/reactions`, {
                      recursive: false,
                    }),
                  ]);
                  return { threadId: t.id, replies, reactions };
                }),
              );
              for (const sub of subResults) {
                if (sub.replies.length > 0) repliesByThread.set(sub.threadId, sub.replies);
                if (sub.reactions.length > 0) reactionsByThread.set(sub.threadId, sub.reactions);
              }
            }
          }

          const filtered = threadRecords
            .filter((rec) => {
              const st = rec.data.status === "resolved" ? "resolved" : "open";
              if (statusFilter !== "all" && st !== statusFilter) return false;
              if (routeFilter !== null) {
                const recRoute =
                  typeof rec.data.route === "string" && rec.data.route.trim()
                    ? normalizePageRoute(rec.data.route)
                    : "/";
                if (recRoute !== routeFilter) return false;
              }
              if (mentionFilter) {
                const threadMatched = matchesCommentMention(rec, mentionFilter);
                const replyMatched = (repliesByThread.get(rec.id) ?? []).some((r) =>
                  matchesCommentMention(r, mentionFilter),
                );
                if (!threadMatched && !replyMatched) return false;
              }
              return true;
            })
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));

          const threads = filtered.slice(0, limit).map((rec) => {
            const route =
              typeof rec.data.route === "string" && rec.data.route.trim()
                ? normalizePageRoute(rec.data.route)
                : "/";
            const replies = repliesByThread.get(rec.id) ?? [];
            const reactions = aggregateCommentReactions(reactionsByThread.get(rec.id) ?? []);
            return toCommentThreadItem(rec, {
              url: commentUrlFor(slugCtx, route),
              replyCount: replies.length,
              ...(Object.keys(reactions).length > 0 ? { reactions } : {}),
            });
          });

          return {
            action: "list",
            databaseId: input.databaseId,
            status: statusFilter,
            route: routeFilter,
            mention: mentionFilter,
            total: filtered.length,
            threads,
          };
        }
        case "get": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const [threadRecord, replySubtree, threadReactions, slugCtx] = await Promise.all([
            db.getRecord(auth, threadPath) as Promise<RecordEnvelope | null>,
            listAllCommentRecords(db, auth, `${threadPath}/replies`, { recursive: true }),
            listAllCommentRecords(db, auth, `${threadPath}/reactions`, { recursive: false }),
            fetchSlugContext(),
          ]);
          if (!threadRecord) {
            throw new FlamingoError("NOT_FOUND", `Comment thread '${input.threadId}' not found.`, {
              hint: "Call comments_manage({ databaseId, action: 'list', status: 'all' }) to see available threads.",
            });
          }
          const replyRecords: RecordEnvelope[] = [];
          const replyReactionsById = new Map<string, RecordEnvelope[]>();
          for (const rec of replySubtree) {
            if (rec.collection === `${threadPath}/replies`) {
              replyRecords.push(rec);
              continue;
            }
            const rrm = COMMENT_REPLY_REACTION_COL_RE.exec(rec.collection);
            if (rrm && rrm[1] === input.threadId) {
              const list = replyReactionsById.get(rrm[2]!) ?? [];
              list.push(rec);
              replyReactionsById.set(rrm[2]!, list);
            }
          }
          const replies = replyRecords
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
            .map((rec) => toCommentReplyItem(rec, replyReactionsById.get(rec.id) ?? []));
          const route =
            typeof threadRecord.data.route === "string" && threadRecord.data.route.trim()
              ? normalizePageRoute(threadRecord.data.route)
              : "/";
          const thread = toCommentThreadItem(threadRecord, {
            url: commentUrlFor(slugCtx, route),
            replyCount: replies.length,
            replies,
            reactions: aggregateCommentReactions(threadReactions),
          });
          return { action: "get", databaseId: input.databaseId, thread };
        }
        case "create": {
          const route = input.route !== undefined ? normalizeCommentRoute(input.route) : "/";
          const body = input.body.trim();
          const quote = input.quote?.trim() || undefined;
          const anchor = quote ? { type: "text", exact: quote } : { type: "page" };
          const [created, slugCtx] = await Promise.all([
            db.createRecord(auth, RESERVED_COMMENTS_COLLECTION, {
              route,
              status: "open",
              anchor,
              body,
              mentions: extractCommentMentions(body),
              author: { $actor: "caller" },
              resolvedBy: null,
              resolvedAt: null,
            }) as Promise<RecordEnvelope>,
            fetchSlugContext(),
          ]);
          const url = commentUrlFor(slugCtx, route);
          return {
            action: "create",
            databaseId: input.databaseId,
            thread: toCommentThreadItem(created, { url, replyCount: 0, reactions: {} }),
            url,
          };
        }
        case "reply": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const parent = (await db.getRecord(auth, threadPath)) as RecordEnvelope | null;
          if (!parent) {
            throw new FlamingoError("NOT_FOUND", `Comment thread '${input.threadId}' not found.`, {
              hint: "Call comments_manage({ databaseId, action: 'list', status: 'all' }) to verify the threadId before replying.",
            });
          }
          const body = input.body.trim();
          const created = (await db.createRecord(auth, `${threadPath}/replies`, {
            body,
            mentions: extractCommentMentions(body),
            author: { $actor: "caller" },
          })) as RecordEnvelope;
          return {
            action: "reply",
            databaseId: input.databaseId,
            threadId: input.threadId,
            reply: toCommentReplyItem(created),
          };
        }
        case "resolve": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const [updated, replies, slugCtx] = await Promise.all([
            db.updateRecord(auth, threadPath, {
              status: "resolved",
              resolvedBy: { $actor: "caller" },
              resolvedAt: { $serverTimestamp: true },
            }) as Promise<RecordEnvelope>,
            listAllCommentRecords(db, auth, `${threadPath}/replies`, { recursive: false }).catch(
              () => [] as RecordEnvelope[],
            ),
            fetchSlugContext(),
          ]);
          const route =
            typeof updated.data.route === "string" && updated.data.route.trim()
              ? normalizePageRoute(updated.data.route)
              : "/";
          return {
            action: "resolve",
            databaseId: input.databaseId,
            thread: toCommentThreadItem(updated, {
              url: commentUrlFor(slugCtx, route),
              replyCount: replies.length,
            }),
          };
        }
        case "reopen": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const [updated, replies, slugCtx] = await Promise.all([
            db.updateRecord(auth, threadPath, {
              status: "open",
              resolvedBy: null,
              resolvedAt: null,
            }) as Promise<RecordEnvelope>,
            listAllCommentRecords(db, auth, `${threadPath}/replies`, { recursive: false }).catch(
              () => [] as RecordEnvelope[],
            ),
            fetchSlugContext(),
          ]);
          const route =
            typeof updated.data.route === "string" && updated.data.route.trim()
              ? normalizePageRoute(updated.data.route)
              : "/";
          return {
            action: "reopen",
            databaseId: input.databaseId,
            thread: toCommentThreadItem(updated, {
              url: commentUrlFor(slugCtx, route),
              replyCount: replies.length,
            }),
          };
        }
        case "delete": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          if (input.replyId) {
            const replyPath = `${threadPath}/replies/${input.replyId}`;
            await db.deleteRecord(auth, replyPath);
            const reactionRecords = await listAllCommentRecords(db, auth, `${replyPath}/reactions`, {
              recursive: false,
            }).catch(() => [] as RecordEnvelope[]);
            const deletedChildren = await deleteCommentSubrecords(db, auth, reactionRecords);
            return {
              action: "delete",
              databaseId: input.databaseId,
              deleted: true,
              threadId: input.threadId,
              replyId: input.replyId,
              ...(deletedChildren > 0 ? { deletedChildren } : {}),
            };
          }
          await db.deleteRecord(auth, threadPath);
          const [replySubtree, threadReactions] = await Promise.all([
            listAllCommentRecords(db, auth, `${threadPath}/replies`, { recursive: true }).catch(
              () => [] as RecordEnvelope[],
            ),
            listAllCommentRecords(db, auth, `${threadPath}/reactions`, { recursive: false }).catch(
              () => [] as RecordEnvelope[],
            ),
          ]);
          const deletedChildren = await deleteCommentSubrecords(db, auth, [...replySubtree, ...threadReactions]);
          return {
            action: "delete",
            databaseId: input.databaseId,
            deleted: true,
            threadId: input.threadId,
            ...(deletedChildren > 0 ? { deletedChildren } : {}),
          };
        }
      }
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

