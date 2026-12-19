import {
  doNames,
  RESERVED_COMMENTS_COLLECTION,
  slugifyMentionHandle,
  type AuditActor,
  type AuthContext,
  type InboxDetailValue,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { isHumanPrincipalId, reportDatabaseActivity } from "../activity.ts";
import {
  asRecordObject,
  cleanCommentString,
  COMMENT_REPLY_COL_RE,
  COMMENT_REPLY_REACTION_COL_RE,
  COMMENT_THREAD_REACTION_COL_RE,
  extractCommentMentions,
  tryNormalizeStoredCommentRoute,
} from "../comments-shared.ts";
import type { Env } from "../env.ts";
import type { UserProfile } from "./user-do.ts";

const MAX_MENTION_CANDIDATES = 50;
const MAX_MENTION_RECIPIENTS = 25;
const MAX_PREVIEW_LENGTH = 280;

export interface CommentActivityDeps {
  env: Pick<Env, "ORG_DO" | "MEMBER_DO" | "USER_DO">;
  getRecordSync: (docPath: string) => RecordEnvelope | null;
  listRepliesSync: (threadId: string) => RecordEnvelope[];
  listStakeholderUserIdsSync: (auth?: AuthContext) => string[];
  actorFromAuth: (auth: AuthContext) => AuditActor;
}

export interface CommentWriteActivityInput {
  meta: { orgId: string; databaseId: string; name: string };
  auth: AuthContext;
  collectionPath: string;
  op: "create" | "update" | "delete";
  record: RecordEnvelope | null;
}

interface AuthorHint {
  name?: string;
  handle?: string;
}

function safeCommentRoute(raw: unknown): string {
  const cleaned = cleanCommentString(raw);
  return (cleaned ? tryNormalizeStoredCommentRoute(cleaned) : null) ?? "/";
}

function buildCommentHref(orgId: string, databaseId: string, route: string, threadId: string): string {
  return `/sites/${encodeURIComponent(orgId)}/${encodeURIComponent(databaseId)}${route}#fl-comment=${encodeURIComponent(threadId)}`;
}

function commentPreview(raw: unknown): string | null {
  const cleaned = cleanCommentString(raw);
  if (!cleaned) return null;
  return cleaned.length > MAX_PREVIEW_LENGTH ? `${cleaned.slice(0, MAX_PREVIEW_LENGTH - 1)}…` : cleaned;
}

function toMatchableHandle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^@+/, "");
  if (!/[a-zA-Z0-9]/.test(cleaned)) return null;
  return slugifyMentionHandle(cleaned);
}

function extractMentionsFromRecord(record: RecordEnvelope): string[] {
  const found = new Set<string>();
  const body = typeof record.data.body === "string" ? record.data.body : "";
  for (const handle of extractCommentMentions(body)) {
    found.add(handle);
  }
  if (Array.isArray(record.data.mentions)) {
    for (const entry of record.data.mentions) {
      if (typeof entry !== "string") continue;
      const handle = toMatchableHandle(entry);
      if (handle) found.add(handle);
    }
  }
  return [...found];
}

function extractHumanAuthor(rec: RecordEnvelope): { userId: string; name?: string; handle?: string } | null {
  const authorObj = asRecordObject(rec.data.author);
  const authorType = cleanCommentString(authorObj?.type);
  const authorId = cleanCommentString(authorObj?.id);
  const candidateId =
    authorId && authorType !== "agent" && authorId !== "member" && isHumanPrincipalId(authorId)
      ? authorId
      : isHumanPrincipalId(rec.ownerId)
        ? rec.ownerId
        : null;
  if (!candidateId) return null;
  const name = cleanCommentString(authorObj?.name) ?? undefined;
  const handle = cleanCommentString(authorObj?.handle) ?? undefined;
  return {
    userId: candidateId,
    ...(name ? { name } : {}),
    ...(handle ? { handle } : {}),
  };
}

function matchesAnyHandle(
  wanted: ReadonlySet<string>,
  userId: string,
  profile: UserProfile | null,
  hint?: AuthorHint,
): boolean {
  const uidHandle = toMatchableHandle(userId);
  if (uidHandle && wanted.has(uidHandle)) return true;
  if (wanted.has(userId.toLowerCase())) return true;

  const nameHandle = toMatchableHandle(profile?.displayName);
  if (nameHandle && wanted.has(nameHandle)) return true;

  if (profile?.email) {
    const email = profile.email.trim();
    const atIdx = email.indexOf("@");
    const localPart = atIdx > 0 ? email.slice(0, atIdx) : email;
    const emailHandle = toMatchableHandle(localPart);
    if (emailHandle && wanted.has(emailHandle)) return true;
  }

  const hintNameHandle = toMatchableHandle(hint?.name);
  if (hintNameHandle && wanted.has(hintNameHandle)) return true;

  const hintHandle = toMatchableHandle(hint?.handle);
  if (hintHandle && wanted.has(hintHandle)) return true;

  return false;
}

async function resolveMentionedUserIds(
  env: Pick<Env, "USER_DO">,
  mentionHandles: readonly string[],
  candidateUserIds: Iterable<string>,
  authorHints: ReadonlyMap<string, AuthorHint>,
  excludeUserId: string | null,
): Promise<string[]> {
  if (mentionHandles.length === 0) return [];
  const wanted = new Set(mentionHandles);
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const uid of candidateUserIds) {
    if (!isHumanPrincipalId(uid) || uid === excludeUserId || seen.has(uid)) continue;
    seen.add(uid);
    candidates.push(uid);
    if (candidates.length >= MAX_MENTION_CANDIDATES) break;
  }
  if (candidates.length === 0) return [];

  const profiles = await Promise.all(
    candidates.map((uid) =>
      env.USER_DO.getByName(doNames.user(uid))
        .getUser()
        .catch(() => null),
    ),
  );

  const matched: string[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const uid = candidates[i]!;
    if (matchesAnyHandle(wanted, uid, profiles[i] ?? null, authorHints.get(uid))) {
      matched.push(uid);
    }
  }
  return matched;
}

function buildMentionDeliveryTasks(
  env: Pick<Env, "MEMBER_DO">,
  input: {
    orgId: string;
    databaseId: string;
    databaseName: string;
    mentionedUserIds: readonly string[];
    title: string;
    body: string | null;
    href: string;
    actor: AuditActor;
    details: Record<string, InboxDetailValue>;
    nowIso: string;
  },
): Promise<unknown>[] {
  const tasks: Promise<unknown>[] = [];
  for (const uid of input.mentionedUserIds.slice(0, MAX_MENTION_RECIPIENTS)) {
    if (!isHumanPrincipalId(uid)) continue;
    tasks.push(
      env.MEMBER_DO.getByName(doNames.member(input.orgId, uid)).appendInboxEvent({
        kind: "comment.mention",
        databaseId: input.databaseId,
        databaseName: input.databaseName,
        title: input.title,
        body: input.body,
        href: input.href,
        actor: input.actor,
        details: input.details,
        markRead: false,
        nowIso: input.nowIso,
      }),
    );
  }
  return tasks;
}

/**
 * Fan out real-time Console Inbox notifications for `flamingo:comments` writes:
 * - New thread → `comment.mention` (unread) to resolved `@mentions`, `comment.create` to remaining stakeholders.
 * - New reply → `comment.mention` (unread) to resolved `@mentions`, `comment.reply` (unread) to thread participants.
 * - Thread resolved → `comment.resolve` to thread author and database stakeholders.
 * - Emoji reactions, deletes, and non-resolve edits are ignored so they never spam Inbox.
 *
 * Fire-and-forget safe: delivery errors are settled and never fail a comment write.
 */
export async function emitCommentWriteActivity(
  deps: CommentActivityDeps,
  input: CommentWriteActivityInput,
): Promise<void> {
  const { meta, auth, collectionPath, op, record } = input;
  if (auth.roleSimulation || op === "delete" || !record) return;
  if (COMMENT_THREAD_REACTION_COL_RE.test(collectionPath) || COMMENT_REPLY_REACTION_COL_RE.test(collectionPath)) {
    return;
  }

  try {
    const nowIso = new Date().toISOString();
    const actor = deps.actorFromAuth(auth);
    const actingUserId =
      actor.type === "user" && isHumanPrincipalId(actor.id) ? actor.id : null;

    if (collectionPath === RESERVED_COMMENTS_COLLECTION && op === "create") {
      const threadId = record.id;
      const route = safeCommentRoute(record.data.route);
      const href = buildCommentHref(meta.orgId, meta.databaseId, route, threadId);
      const preview = commentPreview(record.data.body);
      const stakeholders = deps.listStakeholderUserIdsSync(auth).filter(isHumanPrincipalId);
      const mentionHandles = extractMentionsFromRecord(record);
      const mentionedUserIds = await resolveMentionedUserIds(
        deps.env,
        mentionHandles,
        stakeholders,
        new Map(),
        actingUserId,
      );
      const mentionedSet = new Set(mentionedUserIds);
      const remainingStakeholders = stakeholders.filter((uid) => !mentionedSet.has(uid));

      const tasks: Promise<unknown>[] = [
        ...buildMentionDeliveryTasks(deps.env, {
          orgId: meta.orgId,
          databaseId: meta.databaseId,
          databaseName: meta.name,
          mentionedUserIds,
          title: `Mentioned you on ${route}`,
          body: preview,
          href,
          actor,
          details: { threadId, route, mentions: mentionHandles },
          nowIso,
        }),
        reportDatabaseActivity(deps.env, {
          orgId: meta.orgId,
          databaseId: meta.databaseId,
          databaseName: meta.name,
          kind: "comment.create",
          title: `New comment on ${route}`,
          body: preview,
          href,
          actor,
          details: { threadId, route },
          recipientUserIds: remainingStakeholders,
          nowIso,
        }),
      ];
      await Promise.allSettled(tasks);
      return;
    }

    const replyMatch = COMMENT_REPLY_COL_RE.exec(collectionPath);
    if (replyMatch && op === "create") {
      const threadId = replyMatch[1]!;
      const replyId = record.id;
      const parentThread = deps.getRecordSync(`${RESERVED_COMMENTS_COLLECTION}/${threadId}`);
      const siblingReplies = deps.listRepliesSync(threadId);
      const route = safeCommentRoute(parentThread?.data?.route);
      const href = buildCommentHref(meta.orgId, meta.databaseId, route, threadId);
      const preview = commentPreview(record.data.body);

      const participantIds = new Set<string>();
      const authorHints = new Map<string, AuthorHint>();
      const priorRecords = parentThread ? [parentThread, ...siblingReplies] : siblingReplies;
      for (const rec of priorRecords) {
        if (rec.path === record.path) continue;
        const author = extractHumanAuthor(rec);
        if (!author) continue;
        participantIds.add(author.userId);
        if (!authorHints.has(author.userId) && (author.name || author.handle)) {
          authorHints.set(author.userId, { name: author.name, handle: author.handle });
        }
      }

      const stakeholders = deps.listStakeholderUserIdsSync(auth).filter(isHumanPrincipalId);
      const mentionCandidates = new Set<string>([...stakeholders, ...participantIds]);
      const mentionHandles = extractMentionsFromRecord(record);
      const mentionedUserIds = await resolveMentionedUserIds(
        deps.env,
        mentionHandles,
        mentionCandidates,
        authorHints,
        actingUserId,
      );
      const mentionedSet = new Set(mentionedUserIds);
      const replyRecipients = [...participantIds].filter(
        (uid) => uid !== actingUserId && !mentionedSet.has(uid),
      );

      const tasks: Promise<unknown>[] = [
        ...buildMentionDeliveryTasks(deps.env, {
          orgId: meta.orgId,
          databaseId: meta.databaseId,
          databaseName: meta.name,
          mentionedUserIds,
          title: `Mentioned you in a reply on ${route}`,
          body: preview,
          href,
          actor,
          details: { threadId, replyId, route, mentions: mentionHandles },
          nowIso,
        }),
        reportDatabaseActivity(deps.env, {
          orgId: meta.orgId,
          databaseId: meta.databaseId,
          databaseName: meta.name,
          kind: "comment.reply",
          title: `Replied to a comment on ${route}`,
          body: preview,
          href,
          actor,
          details: { threadId, replyId, route },
          recipientUserIds: replyRecipients,
          forceUnreadForUserIds: replyRecipients,
          nowIso,
        }),
      ];
      await Promise.allSettled(tasks);
      return;
    }

    if (
      collectionPath === RESERVED_COMMENTS_COLLECTION &&
      op === "update" &&
      record.data.status === "resolved"
    ) {
      const threadId = record.id;
      const route = safeCommentRoute(record.data.route);
      const href = buildCommentHref(meta.orgId, meta.databaseId, route, threadId);
      const preview = commentPreview(record.data.body);

      const recipients = new Set<string>();
      const threadAuthor = extractHumanAuthor(record);
      if (threadAuthor && threadAuthor.userId !== actingUserId) {
        recipients.add(threadAuthor.userId);
      }
      for (const uid of deps.listStakeholderUserIdsSync(auth)) {
        if (isHumanPrincipalId(uid) && uid !== actingUserId) {
          recipients.add(uid);
        }
      }

      const recipientList = [...recipients];
      await reportDatabaseActivity(deps.env, {
        orgId: meta.orgId,
        databaseId: meta.databaseId,
        databaseName: meta.name,
        kind: "comment.resolve",
        title: `Resolved comment on ${route}`,
        body: preview,
        href,
        actor,
        details: { threadId, route },
        recipientUserIds: recipientList,
        forceUnreadForUserIds: recipientList,
        nowIso,
      });
    }
  } catch {
    // Non-critical inbox delivery must never fail a comment write.
  }
}
