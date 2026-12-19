import {
  doNames,
  FlamingoError,
  RESERVED_COMMENTS_COLLECTION,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { jsonError } from "../http.ts";
import { currentMembership, orgMemberOnly, resolveAuthFromBouncerSession } from "../auth.ts";
import { assertDatabaseOwner } from "../templates.ts";
import { formatSiteUrl, normalizeSubdomainBase, resolveDatabaseSiteBaseUrl } from "../lib/site-url.ts";
import {
  aggregateCommentReactionsList,
  asRecordObject,
  cleanCommentString,
  COMMENT_REPLY_COL_RE,
  COMMENT_REPLY_REACTION_COL_RE,
  COMMENT_THREAD_REACTION_COL_RE,
  deleteCommentSubtree,
  extractCommentMentions,
  isSafeCommentRoute,
  listCommentSubtree,
  normalizeCommentRoute,
  parseCommentTimestamp,
  parseConsoleCommentAuthor,
  readStoredCommentRoute,
  type ConsoleCommentAuthor,
  type ConsoleCommentReaction,
} from "../comments-shared.ts";
import { requireApiSession } from "./shared.ts";

export type { ConsoleCommentAuthor, ConsoleCommentReaction };
export interface ConsoleCommentAnchor {
  type: "text" | "point" | "page";
  quote: string | null;
  label: string | null;
  selector: string | null;
}
export interface ConsoleCommentReply {
  id: string;
  threadId: string;
  body: string;
  author: ConsoleCommentAuthor;
  createdAt: string;
  updatedAt: string;
  reactions: ConsoleCommentReaction[];
}
export interface ConsoleCommentThread {
  id: string;
  route: string;
  liveUrl: string | null;
  status: "open" | "resolved";
  body: string;
  anchor: ConsoleCommentAnchor;
  author: ConsoleCommentAuthor;
  resolvedBy: ConsoleCommentAuthor | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  replyCount: number;
  replies: ConsoleCommentReply[];
  reactions: ConsoleCommentReaction[];
}
export interface ConsoleDatabaseCommentsResponse {
  databaseId: string;
  databaseName: string;
  siteBaseUrl: string;
  openCount: number;
  resolvedCount: number;
  totalCount: number;
  threads: ConsoleCommentThread[];
  truncated?: boolean;
}

const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const MAX_COMMENT_BODY_LEN = 10_000;
const MAX_COMMENT_QUOTE_LEN = 2_000;
const MAX_COMMENT_ROUTE_LEN = 2_048;
const COMMENTS_RE = /^\/api\/console\/databases\/([^/]+)\/comments$/;
const THREAD_RE = /^\/api\/console\/databases\/([^/]+)\/comments\/([^/]+)$/;
const REPLIES_RE = /^\/api\/console\/databases\/([^/]+)\/comments\/([^/]+)\/replies$/;
const REPLY_RE = /^\/api\/console\/databases\/([^/]+)\/comments\/([^/]+)\/replies\/([^/]+)$/;

function decodeSegment(raw: string, label: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Invalid ${label} ID.`, {
      hint: `Pass a valid URL-encoded ${label} ID.`,
    });
  }
}

function assertSafeDocId(raw: string, label: string): string {
  if (!raw || /\s/.test(raw) || raw.includes("/") || raw === "." || raw === "..") {
    throw new FlamingoError("INVALID_QUERY", `Invalid ${label} ID.`, {
      hint: `Pass a single ${label} document ID without slashes or whitespace.`,
    });
  }
  return raw;
}

function methodNotAllowed(allow: string, method: string): Response {
  return Response.json(
    {
      error: {
        code: "METHOD_NOT_ALLOWED",
        message: `HTTP method '${method}' is not allowed on this endpoint.`,
        retryable: false,
        details: { method, allow },
        hint: `Use one of the allowed methods: ${allow}.`,
      },
    },
    {
      status: 405,
      headers: {
        Allow: allow,
        "Cache-Control": "no-store",
      },
    },
  );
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

function parseAnchor(raw: unknown): ConsoleCommentAnchor {
  const obj = asRecordObject(raw);
  if (obj?.type === "text") {
    return {
      type: "text",
      quote: cleanCommentString(obj.exact),
      label: null,
      selector: cleanCommentString(obj.selector),
    };
  }
  if (obj?.type === "point") {
    return {
      type: "point",
      quote: null,
      label: cleanCommentString(obj.label) ?? cleanCommentString(obj.tagName),
      selector: cleanCommentString(obj.selector),
    };
  }
  return { type: "page", quote: null, label: null, selector: null };
}

function groupCommentThreads(
  records: readonly RecordEnvelope[],
  formatRouteUrl: (route: string) => string | null,
): ConsoleCommentThread[] {
  const threadDocs: RecordEnvelope[] = [];
  const repliesByThread = new Map<string, RecordEnvelope[]>();
  const reactionRecordsByTarget = new Map<string, RecordEnvelope[]>();

  const pushReaction = (targetPath: string, rec: RecordEnvelope) => {
    const list = reactionRecordsByTarget.get(targetPath) ?? [];
    list.push(rec);
    reactionRecordsByTarget.set(targetPath, list);
  };

  for (const rec of records) {
    if (rec.collection === RESERVED_COMMENTS_COLLECTION) {
      threadDocs.push(rec);
      continue;
    }
    const replyM = COMMENT_REPLY_COL_RE.exec(rec.collection);
    if (replyM) {
      const list = repliesByThread.get(replyM[1]!) ?? [];
      list.push(rec);
      repliesByThread.set(replyM[1]!, list);
      continue;
    }
    const threadReactM = COMMENT_THREAD_REACTION_COL_RE.exec(rec.collection);
    if (threadReactM) {
      pushReaction(`${RESERVED_COMMENTS_COLLECTION}/${threadReactM[1]!}`, rec);
      continue;
    }
    const replyReactM = COMMENT_REPLY_REACTION_COL_RE.exec(rec.collection);
    if (replyReactM) {
      pushReaction(`${RESERVED_COMMENTS_COLLECTION}/${replyReactM[1]!}/replies/${replyReactM[2]!}`, rec);
    }
  }

  return threadDocs
    .map((doc): ConsoleCommentThread => {
      const route = readStoredCommentRoute(doc.data.route);
      const replies = (repliesByThread.get(doc.id) ?? [])
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((r): ConsoleCommentReply => ({
          id: r.id,
          threadId: doc.id,
          body: typeof r.data.body === "string" ? r.data.body : "",
          author: parseConsoleCommentAuthor(r.data.author, r.ownerId),
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          reactions: aggregateCommentReactionsList(reactionRecordsByTarget.get(r.path) ?? []),
        }));
      return {
        id: doc.id,
        route,
        liveUrl: formatRouteUrl(route),
        status: doc.data.status === "resolved" ? "resolved" : "open",
        body: typeof doc.data.body === "string" ? doc.data.body : "",
        anchor: parseAnchor(doc.data.anchor),
        author: parseConsoleCommentAuthor(doc.data.author, doc.ownerId),
        resolvedBy: asRecordObject(doc.data.resolvedBy) ? parseConsoleCommentAuthor(doc.data.resolvedBy) : null,
        resolvedAt: parseCommentTimestamp(doc.data.resolvedAt),
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        replyCount: replies.length,
        replies,
        reactions: aggregateCommentReactionsList(reactionRecordsByTarget.get(doc.path) ?? []),
      };
    })
    .sort(
      (a, b) =>
        (b.replies.at(-1)?.createdAt ?? b.updatedAt).localeCompare(a.replies.at(-1)?.createdAt ?? a.updatedAt) ||
        b.createdAt.localeCompare(a.createdAt),
    );
}

/** Owner-only Console Comments moderation routes (`/api/console/databases/:id/comments*`). */
export async function handleConsoleCommentsRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const listMatch = COMMENTS_RE.exec(url.pathname);
  const threadMatch = THREAD_RE.exec(url.pathname);
  const repliesMatch = REPLIES_RE.exec(url.pathname);
  const replyMatch = REPLY_RE.exec(url.pathname);
  if (!listMatch && !threadMatch && !repliesMatch && !replyMatch) return null;

  try {
    if (listMatch && request.method === "GET") {
      const databaseId = decodeSegment(listMatch[1]!, "database");
      const { session, auth, org, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "moderate database comments",
      );
      const [{ records, truncated }, meta, orgSlug] = await Promise.all([
        listCommentSubtree(db, auth, RESERVED_COMMENTS_COLLECTION),
        org.getDatabaseMeta(databaseId),
        org.getOrgSlug().catch(() => null),
      ]);
      const dbSlug = meta?.slug ?? null;
      const siteBaseUrl = resolveDatabaseSiteBaseUrl({
        origin: url.origin,
        subdomainBase: normalizeSubdomainBase(env.SITE_SUBDOMAIN_BASE),
        orgId: session.orgId,
        orgSlug,
        databaseId,
        databaseSlug: dbSlug,
      });
      const formatRouteUrl = (route: string) =>
        isSafeCommentRoute(route)
          ? formatSiteUrl(env, { origin: url.origin, orgId: session.orgId, orgSlug, databaseId, dbSlug, route })
          : null;
      const threads = groupCommentThreads(records, formatRouteUrl);
      const openCount = threads.filter((t) => t.status === "open").length;
      const payload: ConsoleDatabaseCommentsResponse = {
        databaseId,
        databaseName: meta?.name ?? databaseId,
        siteBaseUrl,
        openCount,
        resolvedCount: threads.length - openCount,
        totalCount: threads.length,
        threads,
        ...(truncated ? { truncated: true } : {}),
      };
      return Response.json(payload, NO_STORE);
    }

    if (listMatch && request.method === "POST") {
      const databaseId = decodeSegment(listMatch[1]!, "database");
      const { session, auth, org, db } = await requireConsoleDbOwner(
        request,
        env,
        databaseId,
        "start comment threads",
      );
      const payload = asRecordObject(await request.json().catch(() => null));
      if (!payload) {
        throw new FlamingoError("INVALID_QUERY", "Request body must be a JSON object.", {
          hint: "Send a JSON object with a non-empty string 'body' and optional 'route' and 'quote'.",
        });
      }
      if (payload.route !== undefined && payload.route !== null && typeof payload.route !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Comment 'route' must be a string.", {
          hint: "Provide a clean site path like '/' or '/dashboard'.",
        });
      }
      const rawRoute = typeof payload.route === "string" ? payload.route : "/";
      if (rawRoute.length > MAX_COMMENT_ROUTE_LEN) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Comment 'route' must be at most ${MAX_COMMENT_ROUTE_LEN} characters.`,
          { hint: "Provide a clean site path like '/' or '/dashboard'." },
        );
      }
      const route = normalizeCommentRoute(rawRoute);

      const body = typeof payload.body === "string" ? payload.body.trim() : "";
      if (!body || body.length > MAX_COMMENT_BODY_LEN) {
        throw new FlamingoError(
          "INVALID_QUERY",
          !body
            ? "Comment 'body' must be a non-empty string."
            : `Comment 'body' must be at most ${MAX_COMMENT_BODY_LEN} characters.`,
          {
            hint: `Send JSON with a non-empty 'body' string (up to ${MAX_COMMENT_BODY_LEN} characters).`,
          },
        );
      }

      if (payload.quote !== undefined && payload.quote !== null && typeof payload.quote !== "string") {
        throw new FlamingoError("INVALID_QUERY", "Comment 'quote' must be a string.", {
          hint: `Omit 'quote' or send a string up to ${MAX_COMMENT_QUOTE_LEN} characters.`,
        });
      }
      const quote = typeof payload.quote === "string" ? payload.quote.trim() : "";
      if (quote.length > MAX_COMMENT_QUOTE_LEN) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Comment 'quote' must be at most ${MAX_COMMENT_QUOTE_LEN} characters.`,
          { hint: `Keep quoted text to at most ${MAX_COMMENT_QUOTE_LEN} characters.` },
        );
      }

      const mentions = extractCommentMentions(body);
      const [created, meta, orgSlug] = await Promise.all([
        db.createRecord(
          { ...auth, surface: "comments" },
          RESERVED_COMMENTS_COLLECTION,
          {
            route,
            status: "open",
            body,
            anchor: quote ? { type: "text", exact: quote } : { type: "page" },
            author: { $actor: "caller" },
            resolvedBy: null,
            resolvedAt: null,
            ...(mentions.length > 0 ? { mentions } : {}),
          },
        ) as unknown as Promise<RecordEnvelope>,
        org.getDatabaseMeta(databaseId),
        org.getOrgSlug().catch(() => null),
      ]);
      const dbSlug = meta?.slug ?? null;
      const storedRoute = readStoredCommentRoute(created.data.route);
      const liveUrl = isSafeCommentRoute(storedRoute)
        ? formatSiteUrl(env, { origin: url.origin, orgId: session.orgId, orgSlug, databaseId, dbSlug, route: storedRoute })
        : null;
      const thread: ConsoleCommentThread = {
        id: created.id,
        route: storedRoute,
        liveUrl,
        status: created.data.status === "resolved" ? "resolved" : "open",
        body: typeof created.data.body === "string" ? created.data.body : body,
        anchor: parseAnchor(created.data.anchor),
        author: parseConsoleCommentAuthor(created.data.author, created.ownerId),
        resolvedBy: asRecordObject(created.data.resolvedBy) ? parseConsoleCommentAuthor(created.data.resolvedBy) : null,
        resolvedAt: parseCommentTimestamp(created.data.resolvedAt),
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
        replyCount: 0,
        replies: [],
        reactions: [],
      };
      return Response.json(thread, { status: 201, headers: NO_STORE.headers });
    }

    if (threadMatch && request.method === "PATCH") {
      const databaseId = decodeSegment(threadMatch[1]!, "database");
      const { auth, db } = await requireConsoleDbOwner(request, env, databaseId, "moderate database comments");
      const threadId = assertSafeDocId(decodeSegment(threadMatch[2]!, "comment thread"), "comment thread");
      const body = asRecordObject(await request.json().catch(() => null));
      if (!body || (body.status !== "open" && body.status !== "resolved")) {
        throw new FlamingoError("INVALID_QUERY", "Comment 'status' must be 'open' or 'resolved'.");
      }
      const patch =
        body.status === "resolved"
          ? { status: "resolved", resolvedBy: { $actor: "caller" }, resolvedAt: { $serverTimestamp: true } }
          : { status: "open", resolvedBy: null, resolvedAt: null };
      const updated = (await db.updateRecord(
        auth,
        `${RESERVED_COMMENTS_COLLECTION}/${threadId}`,
        patch,
      )) as unknown as RecordEnvelope;
      return Response.json(
        {
          id: updated.id,
          status: updated.data.status === "resolved" ? "resolved" : "open",
          resolvedBy: asRecordObject(updated.data.resolvedBy) ? parseConsoleCommentAuthor(updated.data.resolvedBy) : null,
          resolvedAt: parseCommentTimestamp(updated.data.resolvedAt),
          updatedAt: updated.updatedAt,
        },
        NO_STORE,
      );
    }

    if (repliesMatch && request.method === "POST") {
      const databaseId = decodeSegment(repliesMatch[1]!, "database");
      const { auth, db } = await requireConsoleDbOwner(request, env, databaseId, "reply to comments");
      const threadId = assertSafeDocId(decodeSegment(repliesMatch[2]!, "comment thread"), "comment thread");
      const payload = asRecordObject(await request.json().catch(() => null));
      const body = typeof payload?.body === "string" ? payload.body.trim() : "";
      if (!body || body.length > MAX_COMMENT_BODY_LEN) {
        throw new FlamingoError(
          "INVALID_QUERY",
          !body
            ? "Comment reply 'body' must be a non-empty string."
            : `Comment reply 'body' must be at most ${MAX_COMMENT_BODY_LEN} characters.`,
          {
            hint: `Send JSON with a non-empty 'body' string (up to ${MAX_COMMENT_BODY_LEN} characters).`,
          },
        );
      }
      const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${threadId}`;
      const parent = (await db.getRecord(auth, threadPath)) as unknown as RecordEnvelope | null;
      if (!parent) {
        throw new FlamingoError("NOT_FOUND", `Comment thread '${threadId}' not found.`, {
          hint: "Refresh comments to verify the thread exists before replying.",
        });
      }
      const mentions = extractCommentMentions(body);
      const created = (await db.createRecord(
        { ...auth, surface: "comments" },
        `${threadPath}/replies`,
        {
          body,
          author: { $actor: "caller" },
          ...(mentions.length > 0 ? { mentions } : {}),
        },
      )) as unknown as RecordEnvelope;
      const reply: ConsoleCommentReply = {
        id: created.id,
        threadId,
        body: typeof created.data.body === "string" ? created.data.body : body,
        author: parseConsoleCommentAuthor(created.data.author, created.ownerId),
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
        reactions: [],
      };
      return Response.json(reply, { status: 201, headers: NO_STORE.headers });
    }

    if (replyMatch && request.method === "DELETE") {
      const databaseId = decodeSegment(replyMatch[1]!, "database");
      const { auth, db } = await requireConsoleDbOwner(request, env, databaseId, "delete a comment reply");
      const threadId = assertSafeDocId(decodeSegment(replyMatch[2]!, "comment thread"), "comment thread");
      const replyId = assertSafeDocId(decodeSegment(replyMatch[3]!, "comment reply"), "comment reply");
      const { deletedCount } = await deleteCommentSubtree(
        db,
        auth,
        `${RESERVED_COMMENTS_COLLECTION}/${threadId}/replies/${replyId}`,
        { isOwner: true, notFoundMessage: `Comment reply '${replyId}' not found.` },
      );
      return Response.json({ deleted: true, threadId, id: replyId, deletedCount }, NO_STORE);
    }

    if (threadMatch && request.method === "DELETE") {
      const databaseId = decodeSegment(threadMatch[1]!, "database");
      const threadId = assertSafeDocId(decodeSegment(threadMatch[2]!, "comment thread"), "comment thread");
      const { auth, db } = await requireConsoleDbOwner(request, env, databaseId, "delete a comment thread");
      const { deletedCount } = await deleteCommentSubtree(
        db,
        auth,
        `${RESERVED_COMMENTS_COLLECTION}/${threadId}`,
        { isOwner: true, notFoundMessage: `Comment thread '${threadId}' not found.` },
      );
      return Response.json({ deleted: true, id: threadId, deletedCount }, NO_STORE);
    }

    const allow = listMatch ? "GET, POST" : threadMatch ? "PATCH, DELETE" : repliesMatch ? "POST" : "DELETE";
    return methodNotAllowed(allow, request.method);
  } catch (err) {
    return jsonError(err, NO_STORE.headers);
  }
}
