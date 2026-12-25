import type {
  CommentsManageInput,
  CommentsManageResult,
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
  COMMENT_REPLY_REACTION_COL_RE,
  deleteCommentSubtree,
  extractCommentMentions,
  listCommentSubtree,
  normalizeCommentRoute,
  readStoredCommentRoute,
} from "../comments-shared.ts";
import { toCommentReplyItem, toCommentThreadItem } from "./comments-items.ts";
import { listComments } from "./comments-list.ts";
import type { BackendContext } from "./helpers.ts";

type CommentsMethods = Pick<FlamingoBackend, "commentsManage">;

export function buildCommentsBackend(ctx: BackendContext): CommentsMethods {
  const { env, dbStub, fetchDatabaseSlugContext, formatDatabasePageUrl } = ctx;

  return {
    commentsManage: async (auth, input: CommentsManageInput): Promise<CommentsManageResult> => {
      if (input.action === "list") return listComments(ctx, auth, input);
      const db = dbStub(auth, input.siteId);
      const fetchSlugContext = () => fetchDatabaseSlugContext(auth, input.siteId);
      const commentUrlFor = (
        slugCtx: { orgSlug: string | null; databaseSlug: string | null },
        route: string,
      ): string => formatDatabasePageUrl(auth, input.siteId, slugCtx, route);

      switch (input.action) {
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
              hint: "Call comments_manage({ siteId, action: 'list', status: 'all' }) to see available threads.",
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
          return { action: "get", siteId: input.siteId, thread };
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
            siteId: input.siteId,
            thread: toCommentThreadItem(created, { url, replyCount: 0, reactions: {} }),
            url,
          };
        }
        case "reply": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const parent = (await db.getRecord(auth, threadPath)) as RecordEnvelope | null;
          if (!parent) {
            throw new FlamingoError("NOT_FOUND", `Comment thread '${input.threadId}' not found.`, {
              hint: "Call comments_manage({ siteId, action: 'list', status: 'all' }) to verify the threadId before replying.",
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
            siteId: input.siteId,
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
            siteId: input.siteId,
            thread: toCommentThreadItem(updated, {
              url: commentUrlFor(slugCtx, route),
              replyCount: repliesRes.records.length,
            }),
          };
        }
        case "delete": {
          const threadPath = `${RESERVED_COMMENTS_COLLECTION}/${input.threadId}`;
          const siteRoles = await databaseRoles(env, auth, input.siteId);
          const isOwner = isDatabaseOwner({ ...auth, siteRoles });
          if (input.replyId) {
            const replyPath = `${threadPath}/replies/${input.replyId}`;
            const { deletedChildren } = await deleteCommentSubtree(db, auth, replyPath, {
              isOwner,
              notFoundMessage: `Comment reply '${input.replyId}' not found.`,
            });
            return {
              action: "delete",
              siteId: input.siteId,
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
            siteId: input.siteId,
            deleted: true,
            threadId: input.threadId,
            ...(deletedChildren > 0 ? { deletedChildren } : {}),
          };
        }
      }
    },
  };
}
