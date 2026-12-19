import {
  FlamingoError,
  MAX_BATCH_OPS,
  MAX_QUERY_LIMIT,
  RESERVED_COMMENTS_COLLECTION,
  slugifyMentionHandle,
  toFlamingoError,
  type AuthContext,
  type QueryResponse,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { CommentAuthorSummary } from "@flamingo/commands";
import type { Env } from "./env.ts";

/** Default page cap for bounded `flamingo:comments` subtree listing (50 × 100 = 5,000 docs). */
export const MAX_COMMENT_LIST_PAGES = 50;

export const SAFE_COMMENT_ROUTE_RE = /^\/[A-Za-z0-9._~/-]*$/;
export const COMMENT_REPLY_COL_RE = new RegExp(`^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/replies$`);
export const COMMENT_THREAD_REACTION_COL_RE = new RegExp(`^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/reactions$`);
export const COMMENT_REPLY_REACTION_COL_RE = new RegExp(
  `^${RESERVED_COMMENTS_COLLECTION}/([^/]+)/replies/([^/]+)/reactions$`,
);

export interface ConsoleCommentAuthor {
  id: string | null;
  name: string;
  handle: string | null;
  isAgent: boolean;
  isOwner: boolean;
  agentName: string | null;
}

export interface ConsoleCommentReaction {
  emoji: string;
  count: number;
  users: string[];
}

export type CommentDatabaseStub = Pick<
  ReturnType<Env["DATABASE_DO"]["getByName"]>,
  "getRecord" | "queryRecords" | "batch"
>;

export function asRecordObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function cleanCommentString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function isSafeCommentRoute(route: string): boolean {
  return SAFE_COMMENT_ROUTE_RE.test(route) && !route.includes("..") && !route.includes("//");
}

/**
 * Normalize a user-supplied comment route: trims whitespace, ensures a leading `/`,
 * validates against traversal (`..`), `//`, and disallowed characters, strips trailing `/`
 * except root `/`, and maps `/index.html` → `/`.
 */
export function normalizeCommentRoute(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (!isSafeCommentRoute(withLeading)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid comment route '${raw}'.`, {
      hint: "Provide a clean site path like '/' or '/dashboard'.",
    });
  }
  const stripped = withLeading.length > 1 ? withLeading.replace(/\/+$/, "") || "/" : "/";
  return stripped === "/index.html" ? "/" : stripped;
}

/**
 * Non-throwing route normalizer for `DatabaseDO` writes: normalizes safe slash-prefixed routes
 * (`/index.html` → `/`, strips trailing `/` except `/`), returning `null` for unsafe or malformed
 * routes so Security Rules (`validThreadRoute`) still reject them with `RULE_DENIED`.
 */
export function tryNormalizeStoredCommentRoute(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || !isSafeCommentRoute(trimmed)) return null;
  const stripped = trimmed.length > 1 ? trimmed.replace(/\/+$/, "") || "/" : "/";
  return stripped === "/index.html" ? "/" : stripped;
}

/** Read and normalize a stored comment thread's `route` field, defaulting to `"/"`. */
export function readStoredCommentRoute(raw: unknown): string {
  const cleaned = cleanCommentString(raw);
  if (!cleaned) return "/";
  const normalized = tryNormalizeStoredCommentRoute(cleaned);
  if (normalized !== null) return normalized;
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

/** Extract an ISO timestamp string from either a plain string or `{ $ts: string }`. */
export function parseCommentTimestamp(raw: unknown): string | null {
  return cleanCommentString(raw) ?? cleanCommentString(asRecordObject(raw)?.$ts);
}

/** Parse a stored `author` / `resolvedBy` object into the compact `CommentAuthorSummary` shape. */
export function parseCommentAuthorSummary(raw: unknown): CommentAuthorSummary | null {
  const obj = asRecordObject(raw);
  if (!obj) return null;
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

/** Parse a stored `author` / `resolvedBy` object into the Console UI's `ConsoleCommentAuthor` shape. */
export function parseConsoleCommentAuthor(raw: unknown, fallbackId?: string | null): ConsoleCommentAuthor {
  const obj = asRecordObject(raw) ?? {};
  const agentName = cleanCommentString(obj.agentName);
  const id = cleanCommentString(obj.id) ?? fallbackId ?? null;
  return {
    id,
    name: agentName ?? cleanCommentString(obj.name) ?? id ?? "Member",
    handle: cleanCommentString(obj.handle),
    isAgent: obj.type === "agent" || Boolean(agentName),
    isOwner: obj.isOwner === true,
    agentName,
  };
}

/** Extract unique slugified `@mention` handles from a comment body. */
export function extractCommentMentions(body: string): string[] {
  const found = new Set<string>();
  const re = /(?:^|[\s(])@([a-zA-Z0-9][a-zA-Z0-9_.-]{0,47})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    found.add(slugifyMentionHandle(match[1]!));
  }
  return [...found];
}

/** Whether a comment thread or reply mentions `rawMention` (case-insensitive, slug-tolerant). */
export function matchesCommentMention(record: RecordEnvelope, rawMention: string): boolean {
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

/** Aggregate per-user reaction records into `{ [emoji]: userIds[] }`. */
export function aggregateCommentReactionsMap(records: readonly RecordEnvelope[]): Record<string, string[]> {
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

/** Aggregate per-user reaction records into a count-sorted list for Console API responses. */
export function aggregateCommentReactionsList(records: readonly RecordEnvelope[]): ConsoleCommentReaction[] {
  const map = aggregateCommentReactionsMap(records);
  return Object.entries(map)
    .map(([emoji, users]) => ({ emoji, count: users.length, users }))
    .sort((a, b) => b.count - a.count || a.emoji.localeCompare(b.emoji));
}

export interface ListCommentSubtreeOptions {
  recursive?: boolean;
  where?: Record<string, unknown>;
  maxPages?: number;
}

/**
 * Bounded paginated query over a `flamingo:comments` collection or subtree.
 * Never swallows query errors; sets `truncated: true` if `nextCursor` remains after `maxPages`.
 */
export async function listCommentSubtree(
  db: CommentDatabaseStub,
  auth: AuthContext,
  collectionPath: string,
  optsOrMaxPages: number | ListCommentSubtreeOptions = MAX_COMMENT_LIST_PAGES,
): Promise<{ records: RecordEnvelope[]; truncated: boolean }> {
  const opts: ListCommentSubtreeOptions =
    typeof optsOrMaxPages === "number" ? { maxPages: optsOrMaxPages } : optsOrMaxPages;
  const maxPages = Math.max(1, opts.maxPages ?? MAX_COMMENT_LIST_PAGES);
  const recursive = opts.recursive ?? true;
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  let truncated = false;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    // Workers RPC stub types cannot express `Record<string, unknown>` document data.
    const page = (await db.queryRecords(auth, {
      collection: collectionPath,
      collectionGroup: false,
      recursive,
      ...(opts.where ? { where: opts.where } : {}),
      limit: MAX_QUERY_LIMIT,
      ...(cursor ? { cursor } : {}),
      explain: false,
    })) as unknown as QueryResponse;
    records.push(...page.records);
    if (!page.nextCursor) {
      cursor = null;
      break;
    }
    cursor = page.nextCursor;
    if (pageIndex === maxPages - 1) {
      truncated = true;
    }
  }

  return { records, truncated };
}

function callerPrincipalIds(auth: AuthContext): Set<string> {
  const ids = new Set<string>();
  if (auth.uid) ids.add(auth.uid);
  if (auth.actorAgent?.id) ids.add(auth.actorAgent.id);
  if (auth.agent?.id) ids.add(auth.agent.id);
  return ids;
}

/** Whether `rec` (thread, reply, or per-user reaction) belongs to `auth`. */
export function isCommentRecordOwnedByCaller(rec: RecordEnvelope, auth: AuthContext): boolean {
  const principals = callerPrincipalIds(auth);
  if (principals.size === 0) return false;
  if (rec.collection.endsWith("/reactions")) {
    return Boolean(auth.uid && rec.id === auth.uid);
  }
  const authorId = cleanCommentString(asRecordObject(rec.data.author)?.id);
  const ownerId = cleanCommentString(rec.ownerId);
  const createdByActorId = cleanCommentString(rec.createdBy?.actorId);
  if (ownerId && !principals.has(ownerId)) return false;
  if (authorId && !principals.has(authorId)) return false;
  if (createdByActorId && !principals.has(createdByActorId)) return false;
  return Boolean(ownerId || authorId || createdByActorId);
}

/**
 * Higher rank deletes FIRST:
 *  - Reply reactions (depth 6) → highest
 *  - Replies (depth 4, `/replies/`) → 2
 *  - Thread reactions (depth 4, `/reactions/`) → 1
 *  - Target parent (`targetPath`) → 0 (ALWAYS LAST)
 */
function commentDeleteRank(path: string, targetPath: string): number {
  if (path === targetPath) return 0;
  const depth = path.split("/").length;
  if (depth >= 6) return depth;
  if (depth === 4 && path.includes("/replies/")) return 2;
  if (depth === 4 && path.includes("/reactions/")) return 1;
  return depth;
}

function countDeleted(paths: readonly string[], targetPath: string): { deletedCount: number; deletedChildren: number } {
  let deletedChildren = 0;
  for (const p of paths) {
    if (p !== targetPath) deletedChildren += 1;
  }
  return { deletedCount: paths.length, deletedChildren };
}

async function deletePathsChunk(
  db: CommentDatabaseStub,
  auth: AuthContext,
  chunk: readonly string[],
  targetPath: string,
): Promise<{ deletedCount: number; deletedChildren: number }> {
  try {
    await db.batch(
      auth,
      chunk.map((path) => ({ op: "delete" as const, path })),
    );
    return countDeleted(chunk, targetPath);
  } catch (err) {
    if (toFlamingoError(err).code !== "NOT_FOUND") throw err;

    // A concurrent request removed one or more paths in this chunk; re-check which still exist
    // (preserving deepest-first order) and delete every remaining record without skipping other users.
    const checked = await Promise.all(
      chunk.map(async (path) => ({
        path,
        exists: Boolean(await db.getRecord(auth, path)),
      })),
    );
    const remaining = checked.filter((entry) => entry.exists).map((entry) => entry.path);
    if (remaining.length === 0) return { deletedCount: 0, deletedChildren: 0 };

    try {
      await db.batch(
        auth,
        remaining.map((path) => ({ op: "delete" as const, path })),
      );
      return countDeleted(remaining, targetPath);
    } catch (retryErr) {
      if (toFlamingoError(retryErr).code !== "NOT_FOUND") throw retryErr;
      const deleted: string[] = [];
      for (const path of remaining) {
        try {
          await db.batch(auth, [{ op: "delete", path }]);
          deleted.push(path);
        } catch (singleErr) {
          if (toFlamingoError(singleErr).code === "NOT_FOUND") continue;
          throw singleErr;
        }
      }
      return countDeleted(deleted, targetPath);
    }
  }
}

export interface DeleteCommentSubtreeOptions {
  isOwner: boolean;
  notFoundMessage?: string;
  maxPages?: number;
}

/**
 * Safely delete a comment thread or reply and all of its descendants:
 * 1. Verify the target record exists (`NOT_FOUND` if missing).
 * 2. List the full subtree under `targetPath` (propagating errors; refusing partial delete if truncated).
 * 3. If `!isOwner`, refuse BEFORE deleting anything if the target or any descendant belongs to another member.
 * 4. Delete deepest records first (reply reactions → replies → thread reactions → target parent LAST)
 *    in chunks of `MAX_BATCH_OPS`, cleanly handling concurrent `NOT_FOUND` races without swallowing real errors.
 */
export async function deleteCommentSubtree(
  db: CommentDatabaseStub,
  auth: AuthContext,
  targetPath: string,
  opts: DeleteCommentSubtreeOptions,
): Promise<{ deletedCount: number; deletedChildren: number }> {
  const target = (await db.getRecord(auth, targetPath)) as unknown as RecordEnvelope | null;
  if (!target) {
    throw new FlamingoError("NOT_FOUND", opts.notFoundMessage ?? `Comment record '${targetPath}' not found.`);
  }

  const maxPages = opts.maxPages ?? MAX_COMMENT_LIST_PAGES;
  const { records: subtreeRecords, truncated } = await listCommentSubtree(db, auth, targetPath, {
    recursive: true,
    maxPages,
  });
  if (truncated) {
    throw new FlamingoError(
      "SCAN_LIMIT_EXCEEDED",
      `Comment subtree at '${targetPath}' exceeds the bounded delete limit (${subtreeRecords.length} records scanned); refusing partial delete.`,
      {
        details: { path: targetPath, scanned: subtreeRecords.length, maxPages },
        hint: "Delete individual child replies first so the subtree fits within the bounded delete limit, then retry.",
      },
    );
  }

  const descendants = subtreeRecords.filter((rec) => rec.path !== targetPath);
  if (!opts.isOwner) {
    if (!isCommentRecordOwnedByCaller(target, auth)) {
      throw new FlamingoError("RULE_DENIED", "Only the comment author or a database owner can delete this comment.", {
        details: { path: targetPath },
        hint: "Ask a database owner to moderate or delete this comment.",
      });
    }
    const otherMemberDescendants = descendants.filter((rec) => !isCommentRecordOwnedByCaller(rec, auth));
    if (otherMemberDescendants.length > 0) {
      const isReply = COMMENT_REPLY_COL_RE.test(target.collection);
      throw new FlamingoError(
        "RULE_DENIED",
        isReply
          ? "Cannot delete a reply that has reactions from other members. Ask a database owner to moderate or delete it."
          : "Cannot delete a thread that has replies or reactions from other members. Ask a database owner to moderate or delete it.",
        {
          details: { path: targetPath, otherMemberDescendantCount: otherMemberDescendants.length },
          hint: "Ask a database owner to moderate or delete this thread.",
        },
      );
    }
  }

  const orderedPaths = [...new Set([...descendants.map((rec) => rec.path), targetPath])].sort(
    (a, b) => commentDeleteRank(b, targetPath) - commentDeleteRank(a, targetPath) || a.localeCompare(b),
  );

  let deletedCount = 0;
  let deletedChildren = 0;
  for (let i = 0; i < orderedPaths.length; i += MAX_BATCH_OPS) {
    const chunk = orderedPaths.slice(i, i + MAX_BATCH_OPS);
    const res = await deletePathsChunk(db, auth, chunk, targetPath);
    deletedCount += res.deletedCount;
    deletedChildren += res.deletedChildren;
  }

  return { deletedCount, deletedChildren };
}
