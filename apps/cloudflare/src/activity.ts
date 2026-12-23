import {
  doNames,
  type AuditActor,
  type DatabaseSurface,
  type InboxDetailValue,
  type InboxEventKind,
} from "@flamingo/protocol";
import type { Env } from "./env.ts";

const MAX_INBOX_RECIPIENTS = 25;

/**
 * Only human-worthy events fan out into personal `MemberDO` Inbox streams.
 * Low-level writes (`records.write`, `pages.publish`, `rules.apply`, etc.) still
 * update `OrgDO` freshness ("Recently edited") and `MemberDO` ("Edited by me"),
 * and control-plane mutations continue logging to the Audit Log.
 */
export const INBOX_NOTIFICATION_KINDS: ReadonlySet<InboxEventKind> = new Set([
  "comment.create",
  "comment.reply",
  "comment.mention",
  "comment.resolve",
  "connection.manage",
  "role.set",
  "notification",
  "database.delete",
  "checkpoint.rollback",
]);

/**
 * Destructive/rollback events that should only notify OTHER stakeholders — never the
 * acting human user's own delete/rollback unless `forceUnreadForUserIds` explicitly includes them.
 */
const OTHER_STAKEHOLDERS_ONLY_KINDS: ReadonlySet<InboxEventKind> = new Set([
  "database.delete",
  "checkpoint.rollback",
]);

/** True when `id` identifies a human user principal (not an agent or service key). */
export function isHumanPrincipalId(id: string | null | undefined): id is string {
  if (!id) return false;
  return !id.startsWith("agt_") && !id.startsWith("svc_") && id !== "system";
}

/** Record that a user opened a database (Inspector or Hosted Site) in their `MemberDO`. */
export async function recordUserDatabaseOpen(
  env: Pick<Env, "MEMBER_DO">,
  input: {
    orgId: string;
    userId: string;
    databaseId: string;
    surface: DatabaseSurface;
  },
): Promise<void> {
  if (!isHumanPrincipalId(input.userId)) return;
  try {
    await env.MEMBER_DO.getByName(doNames.member(input.orgId, input.userId)).recordDatabaseOpen({
      databaseId: input.databaseId,
      surface: input.surface,
    });
  } catch {
    // Non-critical workspace telemetry must never block opening a database or site.
  }
}

export interface DatabaseActivityReport {
  orgId: string;
  databaseId: string;
  databaseName: string | null;
  kind: InboxEventKind;
  title: string;
  body?: string | null;
  href?: string | null;
  actor: AuditActor | null;
  details?: Record<string, InboxDetailValue>;
  /** Human user IDs interested in this database (owners, role holders, session participants, target users). */
  recipientUserIds?: readonly (string | null | undefined)[];
  /** Recipients for whom this event should always arrive unread (e.g., target of a role grant). */
  forceUnreadForUserIds?: readonly (string | null | undefined)[];
  dedupeKey?: string | null;
  /** Whether to update `OrgDO._databases.updated_at` (set false when OrgDO already updated its own row). */
  touchOrg?: boolean;
  /** Whether to update the acting user's `lastEditedAt` in `MemberDO` (default true). */
  recordMemberEdit?: boolean;
  /** Whether to include the acting human user in inbox recipients (default true). */
  includeActorAsRecipient?: boolean;
  nowIso?: string;
}

/**
 * Propagate a database edit/event to:
 * 1. `OrgDO` (org-wide "Recently edited" freshness on `_databases`),
 * 2. the acting user's `MemberDO` ("Edited by me"), and
 * 3. relevant human recipients' `MemberDO` inbox streams.
 *
 * All fan-out calls are settled safely so workspace/inbox telemetry never fails a write.
 */
export async function reportDatabaseActivity(
  env: Pick<Env, "ORG_DO" | "MEMBER_DO">,
  input: DatabaseActivityReport,
): Promise<void> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const tasks: Promise<unknown>[] = [];

  if (input.touchOrg !== false) {
    tasks.push(
      env.ORG_DO.getByName(doNames.org(input.orgId)).touchDatabaseActivity({
        databaseId: input.databaseId,
        updatedAt: nowIso,
        actor: input.actor,
        summary: input.title,
      }),
    );
  }

  const actingUserId =
    input.actor && input.actor.type === "user" && isHumanPrincipalId(input.actor.id)
      ? input.actor.id
      : null;

  if (actingUserId && input.recordMemberEdit !== false) {
    tasks.push(
      env.MEMBER_DO.getByName(doNames.member(input.orgId, actingUserId)).recordDatabaseEdit({
        databaseId: input.databaseId,
        summary: input.title,
        editedAt: nowIso,
      }),
    );
  }

  if (INBOX_NOTIFICATION_KINDS.has(input.kind)) {
    const recipients = new Set<string>();
    const forcedUnread = new Set<string>();
    for (const uid of input.forceUnreadForUserIds ?? []) {
      if (isHumanPrincipalId(uid)) {
        forcedUnread.add(uid);
        recipients.add(uid);
      }
    }
    const excludeSelf = OTHER_STAKEHOLDERS_ONLY_KINDS.has(input.kind);
    for (const uid of input.recipientUserIds ?? []) {
      if (!isHumanPrincipalId(uid)) continue;
      if (excludeSelf && actingUserId && uid === actingUserId && !forcedUnread.has(uid)) {
        continue;
      }
      recipients.add(uid);
    }
    if (actingUserId && input.includeActorAsRecipient !== false && !excludeSelf) {
      recipients.add(actingUserId);
    }

    const isAgentAction = Boolean(
      input.actor?.agentId || input.actor?.type === "agent" || input.actor?.source === "mcp",
    );

    let delivered = 0;
    for (const uid of recipients) {
      if (delivered >= MAX_INBOX_RECIPIENTS) break;
      delivered += 1;

      const isOtherActor = Boolean(input.actor?.id && input.actor.id !== uid);
      const shouldBeUnread = forcedUnread.has(uid) || isAgentAction || isOtherActor;

      tasks.push(
        env.MEMBER_DO.getByName(doNames.member(input.orgId, uid)).appendInboxEvent({
          kind: input.kind,
          databaseId: input.databaseId,
          databaseName: input.databaseName,
          title: input.title,
          body: input.body ?? null,
          href: input.href ?? `/console/databases/${encodeURIComponent(input.databaseId)}`,
          actor: input.actor,
          details: input.details ?? {},
          dedupeKey: input.dedupeKey ?? null,
          markRead: !shouldBeUnread,
          nowIso,
        }),
      );
    }
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}
