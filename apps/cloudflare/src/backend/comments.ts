import type {
  CommentReplyItem,
  CommentsManageInput,
  CommentsManageResult,
  CommentThreadItem,
  FlamingoBackend,
} from "@flamingo/commands";
import { isDatabaseOwner } from "@flamingo/core";
import {
  FlamingoError,
  RESERVED_COMMENTS_COLLECTION,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { databaseRoles } from "../auth.ts";
import {
  aggregateCommentReactionsMap,
  COMMENT_REPLY_COL_RE,
  COMMENT_REPLY_REACTION_COL_RE,
  COMMENT_THREAD_REACTION_COL_RE,
  deleteCommentSubtree,
  extractCommentMentions,
  listCommentSubtree,
  matchesCommentMention,
  normalizeCommentRoute,
  parseCommentAuthorSummary,
  parseCommentTimestamp,
  readStoredCommentRoute,
} from "../comments-shared.ts";
import type { BackendContext } from "./helpers.ts";

function toCommentReplyItem(
  record: RecordEnvelope,
  reactionRecords: readonly RecordEnvelope[] = [],
): CommentReplyItem {
  return {
    id: record.id,
    body: typeof record.data.body === "string" ? record.data.body : "",
    author: parseCommentAuthorSummary(record.data.author),
    reactions: aggregateCommentReactionsMap(reactionRecords),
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
  const route = readStoredCommentRoute(record.data.route);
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
    author: parseCommentAuthorSummary(record.data.author),
    resolvedBy: parseCommentAuthorSummary(record.data.resolvedBy),
    resolvedAt: parseCommentTimestamp(record.data.resolvedAt),
    replyCount: opts.replyCount,
    ...(opts.replies !== undefined ? { replies: opts.replies } : {}),
    ...(opts.reactions !== undefined ? { reactions: opts.reactions } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

type CommentsMethods = Pick<FlamingoBackend, "commentsManage">;

export function buildCommentsBackend(ctx: BackendContext): CommentsMethods {
  const { env, dbStub, fetchDatabaseSlugContext, formatDatabasePageUrl } = ctx;

  return {
    commentsManage: async (auth, input: CommentsManageInput): Promise<CommentsManageResult> => {
      const db = dbStub(auth, input.databaseId);
      const fetchSlugContext = () => fetchDatabaseSlugContext(auth, input.databaseId);
      const commentUrlFor = (
        slugCtx: { orgSlug: string | null; databaseSlug: string | null },
        route: string,
      ): string => formatDatabasePageUrl(auth, input.databaseId, slugCtx, route);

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
          let truncated = false;

          if (routeFilter === null) {
            const [subtree, resolvedSlugCtx] = await Promise.all([
              listCommentSubtree(db, auth, RESERVED_COMMENTS_COLLECTION, { recursive: true }),
              fetchSlugContext(),
            ]);
            slugCtx = resolvedSlugCtx;
            truncated = subtree.truncated;
            for (const rec of subtree.records) {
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
            const [matchedPage, resolvedSlugCtx] = await Promise.all([
              listCommentSubtree(db, auth, RESERVED_COMMENTS_COLLECTION, {
                recursive: false,
                where: { route: routeFilter },
              }),
              fetchSlugContext(),
            ]);
            slugCtx = resolvedSlugCtx;
            truncated = matchedPage.truncated;
            const statusMatched = matchedPage.records.filter((rec) => {
              const st = rec.data.status === "resolved" ? "resolved" : "open";
              return statusFilter === "all" || st === statusFilter;
            });
            threadRecords.push(...statusMatched);
            if (statusMatched.length > 0) {
              const subResults = await Promise.all(
                statusMatched.map(async (t) => {
                  const [repliesRes, reactionsRes] = await Promise.all([
                    listCommentSubtree(db, auth, `${RESERVED_COMMENTS_COLLECTION}/${t.id}/replies`, {
                      recursive: false,
                    }),
                    listCommentSubtree(db, auth, `${RESERVED_COMMENTS_COLLECTION}/${t.id}/reactions`, {
                      recursive: false,
                    }),
                  ]);
                  return {
                    threadId: t.id,
                    replies: repliesRes.records,
                    reactions: reactionsRes.records,
                    truncated: repliesRes.truncated || reactionsRes.truncated,
                  };
                }),
              );
              for (const sub of subResults) {
                if (sub.truncated) truncated = true;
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
                const recRoute = readStoredCommentRoute(rec.data.route);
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
            const route = readStoredCommentRoute(rec.data.route);
            const replies = repliesByThread.get(rec.id) ?? [];
            const reactions = aggregateCommentReactionsMap(reactionsByThread.get(rec.id) ?? []);
            return toCommentThreadItem(rec, {
              url: commentUrlFor(slugCtx, route),
              replyCount: replies.length,
              ...(Object.keys(reactions).length > 0 ? { reactions } : {}),
            });
          });

          const listResult: Extract<CommentsManageResult, { action: "list" }> & { truncated?: boolean } = {
            action: "list",
            databaseId: input.databaseId,
            status: statusFilter,
            route: routeFilter,
            mention: mentionFilter,
            total: filtered.length,
            threads,
            ...(truncated ? { truncated: true } : {}),
          };
          return listResult;
        }
        case "get": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const [threadSettled, repliesSettled, reactionsSettled, slugSettled] = await Promise.allSettled([
            db.getRecord(auth, threadPath) as Promise<RecordEnvelope | null>,
            listCommentSubtree(db, auth, `${threadPath}/replies`, { recursive: true }),
            listCommentSubtree(db, auth, `${threadPath}/reactions`, { recursive: false }),
            fetchSlugContext(),
          ]);
          if (threadSettled.status === "rejected") throw threadSettled.reason;
          const threadRecord = threadSettled.value;
          if (!threadRecord) {
            throw new FlamingoError("NOT_FOUND", `Comment thread '${input.threadId}' not found.`, {
              hint: "Call comments_manage({ databaseId, action: 'list', status: 'all' }) to see available threads.",
            });
          }
          if (repliesSettled.status === "rejected") throw repliesSettled.reason;
          if (reactionsSettled.status === "rejected") throw reactionsSettled.reason;
          if (slugSettled.status === "rejected") throw slugSettled.reason;
          const replySubtreeRes = repliesSettled.value;
          const threadReactionsRes = reactionsSettled.value;
          const slugCtx = slugSettled.value;
          const replyRecords: RecordEnvelope[] = [];
          const replyReactionsById = new Map<string, RecordEnvelope[]>();
          for (const rec of replySubtreeRes.records) {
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
          const route = readStoredCommentRoute(threadRecord.data.route);
          const thread = toCommentThreadItem(threadRecord, {
            url: commentUrlFor(slugCtx, route),
            replyCount: replies.length,
            replies,
            reactions: aggregateCommentReactionsMap(threadReactionsRes.records),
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
        case "resolve":
        case "reopen": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const patch =
            input.action === "resolve"
              ? { status: "resolved", resolvedBy: { $actor: "caller" }, resolvedAt: { $serverTimestamp: true } }
              : { status: "open", resolvedBy: null, resolvedAt: null };
          const [updated, repliesRes, slugCtx] = await Promise.all([
            db.updateRecord(auth, threadPath, patch) as Promise<RecordEnvelope>,
            listCommentSubtree(db, auth, `${threadPath}/replies`, { recursive: false }).catch(() => ({
              records: [] as RecordEnvelope[],
              truncated: false,
            })),
            fetchSlugContext(),
          ]);
          const route = readStoredCommentRoute(updated.data.route);
          return {
            action: input.action,
            databaseId: input.databaseId,
            thread: toCommentThreadItem(updated, {
              url: commentUrlFor(slugCtx, route),
              replyCount: repliesRes.records.length,
            }),
          };
        }
        case "delete": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const dbRoles = await databaseRoles(env, auth, input.databaseId);
          const isOwner = isDatabaseOwner({ ...auth, dbRoles });
          if (input.replyId) {
            const replyPath = `${threadPath}/replies/${input.replyId}`;
            const { deletedChildren } = await deleteCommentSubtree(db, auth, replyPath, {
              isOwner,
              notFoundMessage: `Comment reply '${input.replyId}' not found.`,
            });
            return {
              action: "delete",
              databaseId: input.databaseId,
              deleted: true,
              threadId: input.threadId,
              replyId: input.replyId,
              ...(deletedChildren > 0 ? { deletedChildren } : {}),
            };
          }
          const { deletedChildren } = await deleteCommentSubtree(db, auth, threadPath, {
            isOwner,
            notFoundMessage: `Comment thread '${input.threadId}' not found.`,
          });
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
  };
}
