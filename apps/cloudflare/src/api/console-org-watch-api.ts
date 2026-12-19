import { doNames } from "@flamingo/protocol";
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
  const afterSeq = parseFiniteParam(url.searchParams.get("afterSeq"));
  const timeoutMs = parseFiniteParam(url.searchParams.get("timeoutMs"));

  const result = await env.ORG_DO.getByName(doNames.org(session.orgId)).watchOrgChanges({
    ...(afterSeq !== undefined ? { afterSeq } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });

  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}
