import { z } from "zod";
import {
  doNames,
  FlamingoError,
  InboxEventKindSchema,
  InboxNotifySchema,
  type InboxEventKind,
  type InboxFilter,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { assertOrgAdmin, auditActorFromSession, resolveAuthFromBouncerSession } from "../auth.ts";
import { requireApiSession } from "./shared.ts";

const BulkInboxKindsSchema = z.array(InboxEventKindSchema).min(1).max(32);

function parseOptionalInboxKinds(raw: unknown): InboxEventKind[] | undefined {
  if (raw === undefined) return undefined;
  const parsed = BulkInboxKindsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", "Invalid 'kinds' filter for inbox bulk action.", {
      details: { issues: parsed.error.issues },
      hint: "Pass 1-32 valid InboxEventKind values (for example, ['comment.mention', 'comment.reply']).",
    });
  }
  return [...new Set(parsed.data)];
}

export async function handleConsoleInboxRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/console/inbox" && request.method === "GET") {
    const session = await requireApiSession(request, env, "view inbox");
    const limitParam = url.searchParams.get("limit");
    const beforeSeqParam = url.searchParams.get("beforeSeq");
    const filterParam = url.searchParams.get("filter") as InboxFilter | null;
    const kindParam = url.searchParams.get("kind") as InboxEventKind | null;
    const result = await env.MEMBER_DO.getByName(
      doNames.member(session.orgId, session.userId),
    ).queryInbox({
      ...(filterParam ? { filter: filterParam } : {}),
      ...(url.searchParams.get("databaseId") ? { databaseId: url.searchParams.get("databaseId")! } : {}),
      ...(kindParam ? { kind: kindParam } : {}),
      ...(beforeSeqParam ? { beforeSeq: Number(beforeSeqParam) } : {}),
      ...(limitParam ? { limit: Number(limitParam) } : {}),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/inbox/watch" && request.method === "GET") {
    const session = await requireApiSession(request, env, "watch inbox");
    const afterSeqParam = url.searchParams.get("afterSeq");
    const timeoutParam = url.searchParams.get("timeoutMs");
    const maxEventsParam = url.searchParams.get("maxEvents");
    const result = await env.MEMBER_DO.getByName(
      doNames.member(session.orgId, session.userId),
    ).watchInbox({
      ...(afterSeqParam !== null ? { afterSeq: Number(afterSeqParam) } : {}),
      ...(url.searchParams.get("databaseId") ? { databaseId: url.searchParams.get("databaseId")! } : {}),
      unreadOnly: url.searchParams.get("unreadOnly") === "1" || url.searchParams.get("unreadOnly") === "true",
      ...(timeoutParam !== null ? { timeoutMs: Number(timeoutParam) } : {}),
      ...(maxEventsParam !== null ? { maxEvents: Number(maxEventsParam) } : {}),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/inbox/read" && request.method === "POST") {
    const session = await requireApiSession(request, env, "mark inbox read");
    const body = ((await request.json().catch(() => null)) ?? {}) as {
      eventId?: string;
      upToSeq?: number;
      all?: boolean;
      unread?: boolean;
      databaseId?: string;
      kinds?: unknown;
    };
    const databaseId = typeof body.databaseId === "string" ? body.databaseId.trim() : "";
    const kinds = parseOptionalInboxKinds(body.kinds);
    const result = await env.MEMBER_DO.getByName(
      doNames.member(session.orgId, session.userId),
    ).markInboxRead({
      ...(typeof body.eventId === "string" ? { eventId: body.eventId } : {}),
      ...(typeof body.upToSeq === "number" ? { upToSeq: body.upToSeq } : {}),
      ...(body.all === true ? { all: true } : {}),
      ...(body.unread === true ? { unread: true } : {}),
      ...(databaseId ? { databaseId } : {}),
      ...(kinds ? { kinds } : {}),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/inbox/archive" && request.method === "POST") {
    const session = await requireApiSession(request, env, "archive inbox events");
    const body = ((await request.json().catch(() => null)) ?? {}) as {
      eventId?: string;
      archived?: boolean;
      allRead?: boolean;
      databaseId?: string;
      kinds?: unknown;
    };
    const databaseId = typeof body.databaseId === "string" ? body.databaseId.trim() : "";
    const kinds = parseOptionalInboxKinds(body.kinds);
    const result = await env.MEMBER_DO.getByName(
      doNames.member(session.orgId, session.userId),
    ).archiveInbox({
      ...(typeof body.eventId === "string" ? { eventId: body.eventId } : {}),
      ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
      ...(body.allRead === true ? { allRead: true } : {}),
      ...(databaseId ? { databaseId } : {}),
      ...(kinds ? { kinds } : {}),
    });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }

  if (url.pathname === "/api/console/inbox/events" && request.method === "POST") {
    const session = await requireApiSession(request, env, "send inbox event");
    const raw = await request.json().catch(() => null);
    const parsed = InboxNotifySchema.safeParse(raw);
    if (!parsed.success) {
      throw new FlamingoError("INVALID_QUERY", "Invalid inbox notification payload.");
    }
    const input = parsed.data;
    const targetUserId = input.recipientUserId ?? session.userId;
    if (targetUserId !== session.userId) {
      const auth = await resolveAuthFromBouncerSession(env, session);
      await assertOrgAdmin(env, auth, "send inbox notifications to other organization members");
    }
    const dbMeta = input.databaseId
      ? await env.ORG_DO.getByName(doNames.org(session.orgId)).getDatabaseMeta(input.databaseId).catch(() => null)
      : null;
    const event = await env.MEMBER_DO.getByName(
      doNames.member(session.orgId, targetUserId),
    ).appendInboxEvent({
      kind: "notification",
      databaseId: input.databaseId ?? null,
      databaseName: dbMeta?.name ?? null,
      title: input.title,
      body: input.body ?? null,
      href:
        input.href ??
        (input.databaseId ? `/databases/${encodeURIComponent(input.databaseId)}` : null),
      actor: auditActorFromSession(session),
      dedupeKey: input.dedupeKey ?? null,
      markRead: false,
    });
    return Response.json(event, { status: 201, headers: { "Cache-Control": "no-store" } });
  }
  return null;
}
