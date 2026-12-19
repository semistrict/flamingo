import {
  doNames, FlamingoError, MAX_BATCH_OPS, MAX_QUERY_LIMIT, RESERVED_COMMENTS_COLLECTION,
  type AuthContext, type BatchOperation, type QueryResponse, type RecordEnvelope,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { jsonError } from "../http.ts";
import { currentMembership, orgMemberOnly, resolveAuthFromBouncerSession } from "../auth.ts";
import { assertDatabaseOwner } from "../templates.ts";
import { formatSiteUrl, normalizeSubdomainBase, resolveDatabaseSiteBaseUrl } from "../lib/site-url.ts";
import { requireApiSession } from "./shared.ts";

export interface ConsoleCommentAuthor {
  id: string | null; name: string; handle: string | null; isAgent: boolean; isOwner: boolean; agentName: string | null;
}
export interface ConsoleCommentReaction { emoji: string; count: number; users: string[]; }
export interface ConsoleCommentAnchor { type: "text" | "point" | "page"; quote: string | null; label: string | null; selector: string | null; }
export interface ConsoleCommentReply {
  id: string; threadId: string; body: string; author: ConsoleCommentAuthor;
  createdAt: string; updatedAt: string; reactions: ConsoleCommentReaction[];
}
export interface ConsoleCommentThread {
  id: string; route: string; liveUrl: string | null; status: "open" | "resolved"; body: string;
  anchor: ConsoleCommentAnchor; author: ConsoleCommentAuthor;
  resolvedBy: ConsoleCommentAuthor | null; resolvedAt: string | null;
  createdAt: string; updatedAt: string; replyCount: number;
  replies: ConsoleCommentReply[]; reactions: ConsoleCommentReaction[];
}
export interface ConsoleDatabaseCommentsResponse {
  databaseId: string; databaseName: string; siteBaseUrl: string;
  openCount: number; resolvedCount: number; totalCount: number; threads: ConsoleCommentThread[];
}

const MAX_LIST_BATCHES = 50;
const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const COMMENTS_RE = /^\/api\/console\/databases\/([^/]+)\/comments$/;
const THREAD_RE = /^\/api\/console\/databases\/([^/]+)\/comments\/([^/]+)$/;
const REPLY_RE = /^\/api\/console\/databases\/([^/]+)\/comments\/([^/]+)\/replies\/([^/]+)$/;
const REPLY_COL_RE = new RegExp(`^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/replies$`);
const THREAD_REACT_RE = new RegExp(`^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/reactions$`);
const REPLY_REACT_RE = new RegExp(`^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/replies/([^/]+)/reactions$`);
const SAFE_ROUTE_RE = /^\/[A-Za-z0-9._~/-]*$/;

const asObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const cleanStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const parseTimestamp = (raw: unknown): string | null => cleanStr(raw) ?? cleanStr(asObj(raw)?.$ts);

function assertSafeDocId(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("/") || trimmed === "." || trimmed === "..") {
    throw new FlamingoError("INVALID_QUERY", `Invalid ${label} ID.`, {
      hint: `Pass a single ${label} document ID without slashes.`,
    });
  }
  return trimmed;
}

async function requireConsoleDbOwner(request: Request, env: Env, databaseId: string, action: string) {
  const session = await requireApiSession(request, env, action);
  const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
  const caller = orgMemberOnly(await currentMembership(env, auth));
  await assertDatabaseOwner(env, caller, databaseId, action);
  return {
    session,
    auth: caller,
    org: env.ORG_DO.getByName(doNames.org(session.orgId)),
    db: env.DATABASE_DO.getByName(doNames.database(session.orgId, databaseId)),
  };
}

async function listSubtree(db: ReturnType<Env["DATABASE_DO"]["getByName"]>, auth: AuthContext, prefix: string): Promise<RecordEnvelope[]> {
  const all: RecordEnvelope[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < MAX_LIST_BATCHES; i++) {
    const page = (await db.queryRecords(auth, {
      collection: prefix, collectionGroup: false, recursive: true, explain: false, limit: MAX_QUERY_LIMIT, ...(cursor ? { cursor } : {}),
    })) as unknown as QueryResponse;
    all.push(...page.records);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  return all;
}

function parseAuthor(raw: unknown, fallbackId?: string | null): ConsoleCommentAuthor {
  const obj = asObj(raw) ?? {};
  const agentName = cleanStr(obj.agentName);
  const id = cleanStr(obj.id) ?? fallbackId ?? null;
  return {
    id, name: agentName ?? cleanStr(obj.name) ?? id ?? "Member", handle: cleanStr(obj.handle),
    isAgent: obj.type === "agent" || Boolean(agentName), isOwner: obj.isOwner === true, agentName,
  };
}

function parseAnchor(raw: unknown): ConsoleCommentAnchor {
  const obj = asObj(raw);
  if (obj?.type === "text") return { type: "text", quote: cleanStr(obj.exact), label: null, selector: cleanStr(obj.selector) };
  if (obj?.type === "point") return { type: "point", quote: null, label: cleanStr(obj.label) ?? cleanStr(obj.tagName), selector: cleanStr(obj.selector) };
  return { type: "page", quote: null, label: null, selector: null };
}

function aggregateReactions(byUser: Map<string, string[]> | undefined): ConsoleCommentReaction[] {
  if (!byUser || byUser.size === 0) return [];
  const byEmoji = new Map<string, string[]>();
  for (const [uid, emojis] of byUser.entries()) {
    for (const emoji of emojis) {
      const users = byEmoji.get(emoji) ?? [];
      if (!users.includes(uid)) users.push(uid);
      byEmoji.set(emoji, users);
    }
  }
  return [...byEmoji.entries()]
    .map(([emoji, users]) => ({ emoji, count: users.length, users }))
    .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
}

function groupCommentThreads(records: readonly RecordEnvelope[], formatRouteUrl: (route: string) => string | null): ConsoleCommentThread[] {
  const threadDocs: RecordEnvelope[] = [];
  const repliesByThread = new Map<string, RecordEnvelope[]>();
  const reactionsByTarget = new Map<string, Map<string, string[]>>();

  const addReaction = (targetPath: string, uid: string, emojisRaw: unknown) => {
    if (!Array.isArray(emojisRaw)) return;
    const emojis = emojisRaw.filter((e): e is string => typeof e === "string" && e.trim().length > 0);
    if (!emojis.length) return;
    const map = reactionsByTarget.get(targetPath) ?? new Map<string, string[]>();
    map.set(uid, emojis);
    reactionsByTarget.set(targetPath, map);
  };

  for (const rec of records) {
    if (rec.collection === RESERVED_COMMENTS_COLLECTION) {
      threadDocs.push(rec);
    } else {
      const replyM = REPLY_COL_RE.exec(rec.collection);
      const threadReactM = !replyM ? THREAD_REACT_RE.exec(rec.collection) : null;
      const replyReactM = !replyM && !threadReactM ? REPLY_REACT_RE.exec(rec.collection) : null;
      if (replyM) {
        const list = repliesByThread.get(replyM[1]!) ?? [];
        list.push(rec);
        repliesByThread.set(replyM[1]!, list);
      } else if (threadReactM) {
        addReaction(`${RESERVED_COMMENTS_COLLECTION}/${threadReactM[1]!}`, rec.id, rec.data.emojis);
      } else if (replyReactM) {
        addReaction(`${RESERVED_COMMENTS_COLLECTION}/${replyReactM[1]!}/replies/${replyReactM[2]!}`, rec.id, rec.data.emojis);
      }
    }
  }

  return threadDocs
    .map((doc): ConsoleCommentThread => {
      const rawRoute = cleanStr(doc.data.route) ?? "/";
      const route = rawRoute.startsWith("/") ? rawRoute : `/${rawRoute}`;
      const replies = (repliesByThread.get(doc.id) ?? [])
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((r): ConsoleCommentReply => ({
          id: r.id, threadId: doc.id, body: typeof r.data.body === "string" ? r.data.body : "",
          author: parseAuthor(r.data.author, r.ownerId), createdAt: r.createdAt, updatedAt: r.updatedAt,
          reactions: aggregateReactions(reactionsByTarget.get(r.path)),
        }));
      return {
        id: doc.id, route, liveUrl: formatRouteUrl(route),
        status: doc.data.status === "resolved" ? "resolved" : "open",
        body: typeof doc.data.body === "string" ? doc.data.body : "",
        anchor: parseAnchor(doc.data.anchor), author: parseAuthor(doc.data.author, doc.ownerId),
        resolvedBy: asObj(doc.data.resolvedBy) ? parseAuthor(doc.data.resolvedBy) : null,
        resolvedAt: parseTimestamp(doc.data.resolvedAt), createdAt: doc.createdAt, updatedAt: doc.updatedAt,
        replyCount: replies.length, replies, reactions: aggregateReactions(reactionsByTarget.get(doc.path)),
      };
    })
    .sort((a, b) => (b.replies.at(-1)?.createdAt ?? b.updatedAt).localeCompare(a.replies.at(-1)?.createdAt ?? a.updatedAt) || b.createdAt.localeCompare(a.createdAt));
}

async function deleteSubtree(db: ReturnType<Env["DATABASE_DO"]["getByName"]>, auth: AuthContext, rootPath: string, notFoundMessage: string): Promise<number> {
  const records = await listSubtree(db, auth, rootPath);
  if (records.length === 0) throw new FlamingoError("NOT_FOUND", notFoundMessage);
  const paths = [...new Set(records.map((r) => r.path))].sort((a, b) => b.split("/").length - a.split("/").length || a.localeCompare(b));
  for (let i = 0; i < paths.length; i += MAX_BATCH_OPS) {
    const ops: BatchOperation[] = paths.slice(i, i + MAX_BATCH_OPS).map((path) => ({ op: "delete", path }));
    await db.batch(auth, ops);
  }
  return paths.length;
}

/** Owner-only Console Comments moderation routes (`/api/console/databases/:id/comments*`). */
export async function handleConsoleCommentsRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const listMatch = COMMENTS_RE.exec(url.pathname);
  const threadMatch = THREAD_RE.exec(url.pathname);
  const replyMatch = REPLY_RE.exec(url.pathname);
  if (!listMatch && !threadMatch && !replyMatch) return null;

  try {
    if (listMatch && request.method === "GET") {
      const databaseId = decodeURIComponent(listMatch[1]!);
      const { session, auth, org, db } = await requireConsoleDbOwner(request, env, databaseId, "moderate database comments");
      const [records, meta, orgSlug] = await Promise.all([
        listSubtree(db, auth, RESERVED_COMMENTS_COLLECTION),
        org.getDatabaseMeta(databaseId),
        org.getOrgSlug().catch(() => null),
      ]);
      const dbSlug = meta?.slug ?? null;
      const siteBaseUrl = resolveDatabaseSiteBaseUrl({
        origin: url.origin, subdomainBase: normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE),
        orgId: session.orgId, orgSlug, databaseId, databaseSlug: dbSlug,
      });
      const formatRouteUrl = (route: string) =>
        SAFE_ROUTE_RE.test(route) && !route.includes("..") && !route.includes("//")
          ? formatSiteUrl(env, { origin: url.origin, orgId: session.orgId, orgSlug, databaseId, dbSlug, route })
          : null;
      const threads = groupCommentThreads(records, formatRouteUrl);
      const openCount = threads.filter((t) => t.status === "open").length;
      const payload: ConsoleDatabaseCommentsResponse = {
        databaseId, databaseName: meta?.name ?? databaseId, siteBaseUrl,
        openCount, resolvedCount: threads.length - openCount, totalCount: threads.length, threads,
      };
      return Response.json(payload, NO_STORE);
    }

    if (threadMatch && request.method === "PATCH") {
      const databaseId = decodeURIComponent(threadMatch[1]!);
      const threadId = assertSafeDocId(decodeURIComponent(threadMatch[2]!), "comment thread");
      const { auth, db } = await requireConsoleDbOwner(request, env, databaseId, "moderate database comments");
      const body = asObj(await request.json().catch(() => null));
      if (!body || (body.status !== "open" && body.status !== "resolved")) {
        throw new FlamingoError("INVALID_QUERY", "Comment 'status' must be 'open' or 'resolved'.");
      }
      const patch = body.status === "resolved"
        ? { status: "resolved", resolvedBy: { $actor: "caller" }, resolvedAt: { $ts: "now" } }
        : { status: "open", resolvedBy: null, resolvedAt: null };
      const updated = (await db.updateRecord(auth, `${RESERVED_COMMENTS_COLLECTION}/${threadId}`, patch)) as unknown as RecordEnvelope;
      return Response.json({
        id: updated.id, status: updated.data.status === "resolved" ? "resolved" : "open",
        resolvedBy: asObj(updated.data.resolvedBy) ? parseAuthor(updated.data.resolvedBy) : null,
        resolvedAt: parseTimestamp(updated.data.resolvedAt), updatedAt: updated.updatedAt,
      }, NO_STORE);
    }

    if (replyMatch && request.method === "DELETE") {
      const databaseId = decodeURIComponent(replyMatch[1]!);
      const threadId = assertSafeDocId(decodeURIComponent(replyMatch[2]!), "comment thread");
      const replyId = assertSafeDocId(decodeURIComponent(replyMatch[3]!), "comment reply");
      const { auth, db } = await requireConsoleDbOwner(request, env, databaseId, "delete a comment reply");
      const deletedCount = await deleteSubtree(db, auth, `${RESERVED_COMMENTS_COLLECTION}/${threadId}/replies/${replyId}`, `Comment reply '${replyId}' not found.`);
      return Response.json({ deleted: true, threadId, id: replyId, deletedCount }, NO_STORE);
    }

    if (threadMatch && request.method === "DELETE") {
      const databaseId = decodeURIComponent(threadMatch[1]!);
      const threadId = assertSafeDocId(decodeURIComponent(threadMatch[2]!), "comment thread");
      const { auth, db } = await requireConsoleDbOwner(request, env, databaseId, "delete a comment thread");
      const deletedCount = await deleteSubtree(db, auth, `${RESERVED_COMMENTS_COLLECTION}/${threadId}`, `Comment thread '${threadId}' not found.`);
      return Response.json({ deleted: true, id: threadId, deletedCount }, NO_STORE);
    }

    return null;
  } catch (err) {
    return jsonError(err, NO_STORE.headers);
  }
}
