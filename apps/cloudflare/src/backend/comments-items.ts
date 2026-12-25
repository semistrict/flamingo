import type { CommentReplyItem, CommentThreadItem } from "@flamingo/commands";
import type { RecordEnvelope } from "@flamingo/protocol";
import {
  aggregateCommentReactionsMap,
  parseCommentAuthorSummary,
  parseCommentTimestamp,
  readStoredCommentRoute,
} from "../comments-shared.ts";

export function toCommentReplyItem(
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

export function commentThreadStatus(record: RecordEnvelope): "open" | "resolved" {
  return record.data.status === "resolved" ? "resolved" : "open";
}

export function toCommentThreadItem(
  record: RecordEnvelope,
  opts: Pick<CommentThreadItem, "replyCount" | "site" | "replies" | "myReplies" | "reactions"> & { url: string | null },
): CommentThreadItem {
  const anchor =
    record.data.anchor && typeof record.data.anchor === "object" && !Array.isArray(record.data.anchor)
      ? (record.data.anchor as Record<string, unknown>)
      : null;
  return {
    id: record.id,
    ...(opts.site !== undefined ? { site: opts.site } : {}),
    route: readStoredCommentRoute(record.data.route),
    url: opts.url,
    status: commentThreadStatus(record),
    body: typeof record.data.body === "string" ? record.data.body : "",
    anchor,
    author: parseCommentAuthorSummary(record.data.author),
    resolvedBy: parseCommentAuthorSummary(record.data.resolvedBy),
    resolvedAt: parseCommentTimestamp(record.data.resolvedAt),
    replyCount: opts.replyCount,
    ...(opts.replies !== undefined ? { replies: opts.replies } : {}),
    ...(opts.myReplies !== undefined ? { myReplies: opts.myReplies } : {}),
    ...(opts.reactions !== undefined ? { reactions: opts.reactions } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
