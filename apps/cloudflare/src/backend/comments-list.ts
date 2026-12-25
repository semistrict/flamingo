import type { CommentsListInput, CommentsListResult, CommentThreadItem } from "@flamingo/commands";
import {
  RESERVED_COMMENTS_COLLECTION,
  toFlamingoError,
  type AuthContext,
  type OrgOverview,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  aggregateCommentReactionsMap,
  COMMENT_REPLY_COL_RE,
  COMMENT_THREAD_REACTION_COL_RE,
  isCommentRecordOwnedByCaller,
  listCommentSubtree,
  matchesCommentMention,
  normalizeCommentRoute,
  readStoredCommentRoute,
  type CommentDatabaseStub,
} from "../comments-shared.ts";
import { mapConcurrent } from "../lib/map-concurrent.ts";
import { commentThreadStatus, toCommentReplyItem, toCommentThreadItem } from "./comments-items.ts";
import type { BackendContext } from "./helpers.ts";

const DEFAULT_LIMIT = 50;
/** How many sites' Durable Objects one list across the organization reads at a time. */
const SITES_AT_ONCE = 25;

interface ThreadFilter {
  status: "open" | "resolved" | "all";
  route: string | null;
  mention: string | null;
  mine: boolean;
  limit: number;
}

interface ThreadRecords {
  thread: RecordEnvelope;
  replies: RecordEnvelope[];
  reactions: RecordEnvelope[];
}

interface Listed<T> {
  items: T[];
  /** The site has more comments than one list reads. */
  truncated: boolean;
}

/** Newest first; both a stored thread and a listed one have these fields. */
function newestFirst(a: { id: string; createdAt: string }, b: { id: string; createdAt: string }): number {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

function parseFilter(input: CommentsListInput): ThreadFilter {
  return {
    status: input.status ?? "open",
    route: input.route !== undefined ? normalizeCommentRoute(input.route) : null,
    mention: input.mention?.trim().replace(/^@+/, "") || null,
    mine: input.mine ?? false,
    limit: input.limit ?? DEFAULT_LIMIT,
  };
}

function groupByThread(records: readonly RecordEnvelope[], collection: RegExp): Map<string, RecordEnvelope[]> {
  const byThread = new Map<string, RecordEnvelope[]>();
  for (const record of records) {
    const threadId = collection.exec(record.collection)?.[1];
    if (threadId === undefined) continue;
    const group = byThread.get(threadId);
    if (group) group.push(record);
    else byThread.set(threadId, [record]);
  }
  return byThread;
}

/** Every thread of a site, read with its replies and reactions as one subtree. */
async function readAllThreads(db: CommentDatabaseStub, auth: AuthContext): Promise<Listed<ThreadRecords>> {
  const { records, truncated } = await listCommentSubtree(db, auth, RESERVED_COMMENTS_COLLECTION, { recursive: true });
  const replies = groupByThread(records, COMMENT_REPLY_COL_RE);
  const reactions = groupByThread(records, COMMENT_THREAD_REACTION_COL_RE);
  const items = records
    .filter((record) => record.collection === RESERVED_COMMENTS_COLLECTION)
    .map((thread) => ({
      thread,
      replies: replies.get(thread.id) ?? [],
      reactions: reactions.get(thread.id) ?? [],
    }));
  return { items, truncated };
}

/** One page's threads, then the replies and reactions of those with the wanted status. */
async function readRouteThreads(
  db: CommentDatabaseStub,
  auth: AuthContext,
  route: string,
  hasStatus: (thread: RecordEnvelope) => boolean,
): Promise<Listed<ThreadRecords>> {
  const matched = await listCommentSubtree(db, auth, RESERVED_COMMENTS_COLLECTION, { recursive: false, where: { route } });
  let { truncated } = matched;
  const items = await Promise.all(
    matched.records.filter(hasStatus).map(async (thread) => {
      const path = `${RESERVED_COMMENTS_COLLECTION}/${thread.id}`;
      const [replies, reactions] = await Promise.all([
        listCommentSubtree(db, auth, `${path}/replies`, { recursive: false }),
        listCommentSubtree(db, auth, `${path}/reactions`, { recursive: false }),
      ]);
      truncated ||= replies.truncated || reactions.truncated;
      return { thread, replies: replies.records, reactions: reactions.records };
    }),
  );
  return { items, truncated };
}

/** The threads of one site that `filter` lets through, newest first, before its limit. */
async function matchingThreads(
  db: CommentDatabaseStub,
  auth: AuthContext,
  filter: ThreadFilter,
): Promise<Listed<ThreadRecords>> {
  const { route, mention } = filter;
  const hasStatus = (thread: RecordEnvelope) => filter.status === "all" || commentThreadStatus(thread) === filter.status;
  const { items, truncated } =
    route === null ? await readAllThreads(db, auth) : await readRouteThreads(db, auth, route, hasStatus);

  const matches = ({ thread, replies }: ThreadRecords): boolean => {
    if (!hasStatus(thread)) return false;
    if (route !== null && readStoredCommentRoute(thread.data.route) !== route) return false;
    const comments = [thread, ...replies];
    if (mention !== null && !comments.some((comment) => matchesCommentMention(comment, mention))) return false;
    return !filter.mine || comments.some((comment) => isCommentRecordOwnedByCaller(comment, auth));
  };
  return { items: items.filter(matches).sort((a, b) => newestFirst(a.thread, b.thread)), truncated };
}

function toListedThread(
  auth: AuthContext,
  filter: ThreadFilter,
  { thread, replies, reactions }: ThreadRecords,
  opts: Pick<CommentThreadItem, "site"> & { url: string },
): CommentThreadItem {
  const reactionsByEmoji = aggregateCommentReactionsMap(reactions);
  return toCommentThreadItem(thread, {
    ...opts,
    replyCount: replies.length,
    ...(filter.mine
      ? {
          myReplies: replies
            .filter((reply) => isCommentRecordOwnedByCaller(reply, auth))
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
            .map((reply) => {
              const { reactions: _reactions, ...item } = toCommentReplyItem(reply);
              return item;
            }),
        }
      : {}),
    ...(Object.keys(reactionsByEmoji).length > 0 ? { reactions: reactionsByEmoji } : {}),
  });
}

/** What a result says of the filter it was made with. */
function describeFilter({ status, route, mention, mine }: ThreadFilter) {
  return { status, route, mention, ...(mine ? { mine: true as const } : {}) };
}

async function listSiteComments(
  ctx: BackendContext,
  auth: AuthContext,
  siteId: string,
  filter: ThreadFilter,
): Promise<CommentsListResult> {
  const [{ items, truncated }, slugs] = await Promise.all([
    matchingThreads(ctx.dbStub(auth, siteId), auth, filter),
    ctx.fetchDatabaseSlugContext(auth, siteId),
  ]);
  return {
    action: "list",
    siteId,
    ...describeFilter(filter),
    total: items.length,
    threads: items.slice(0, filter.limit).map((item) =>
      toListedThread(auth, filter, item, {
        url: ctx.formatDatabasePageUrl(auth, siteId, slugs, readStoredCommentRoute(item.thread.data.route)),
      }),
    ),
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * The comments of every site the caller can see. A site that refuses the caller, or fails, is
 * named in `unavailable` and never hides the comments of the others.
 */
async function listOrgComments(ctx: BackendContext, auth: AuthContext, filter: ThreadFilter): Promise<CommentsListResult> {
  const { sites, orgSlug } = (await ctx.orgStub(auth).getOverview(auth)) as unknown as OrgOverview;
  const unavailable: NonNullable<CommentsListResult["unavailable"]> = [];
  const perSite = await mapConcurrent(sites, SITES_AT_ONCE, async ({ id, name, slug }) => {
    try {
      const { items, truncated } = await matchingThreads(ctx.dbStub(auth, id), auth, filter);
      const slugs = { orgSlug: orgSlug ?? null, databaseSlug: slug ?? null };
      // The newest threads of all sites are among the newest of each.
      const threads = items.slice(0, filter.limit).map((item) =>
        toListedThread(auth, filter, item, {
          site: { id, name },
          url: ctx.formatDatabasePageUrl(auth, id, slugs, readStoredCommentRoute(item.thread.data.route)),
        }),
      );
      return { total: items.length, threads, truncated };
    } catch (err) {
      const { code, message } = toFlamingoError(err);
      unavailable.push({ site: { id, name }, code, message });
      return { total: 0, threads: [], truncated: false };
    }
  });
  return {
    action: "list",
    siteId: null,
    ...describeFilter(filter),
    total: perSite.reduce((sum, site) => sum + site.total, 0),
    threads: perSite.flatMap((site) => site.threads).sort(newestFirst).slice(0, filter.limit),
    ...(perSite.some((site) => site.truncated) ? { truncated: true } : {}),
    ...(unavailable.length > 0 ? { unavailable } : {}),
  };
}

/** `comments_manage({ action: "list" })`: one site's comments, or every site's without a `siteId`. */
export function listComments(ctx: BackendContext, auth: AuthContext, input: CommentsListInput): Promise<CommentsListResult> {
  const filter = parseFilter(input);
  return input.siteId === undefined ? listOrgComments(ctx, auth, filter) : listSiteComments(ctx, auth, input.siteId, filter);
}
