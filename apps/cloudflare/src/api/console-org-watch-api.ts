import { doNames, FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { requireApiSession } from "./shared.ts";

function parseFiniteParam(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export async function handleConsoleOrgWatchApi(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  if (url.pathname !== "/api/console/org/watch" || request.method !== "GET") {
    return null;
  }

  const session = await requireApiSession(request, env, "watch organization changes");
  if (session.roles.includes("guest")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Guests cannot manage or inspect organization-wide resources.");
  }
  const member = await env.MEMBER_DO.getByName(doNames.member(session.orgId, session.userId)).getMemberContext();
  if (!member) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "You are no longer a member of this organization.");
  }
  if (member.isGuest || member.roles.includes("guest")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "Guests cannot manage or inspect organization-wide resources.");
  }

  const afterSeq = parseFiniteParam(url.searchParams.get("afterSeq"));
  const timeoutMs = parseFiniteParam(url.searchParams.get("timeoutMs"));
  const epoch = url.searchParams.get("epoch")?.trim() || undefined;

  const result = await env.ORG_DO.getByName(doNames.org(session.orgId)).watchOrgChanges({
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(epoch !== undefined ? { epoch } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    userId: session.userId,
  });

  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}
