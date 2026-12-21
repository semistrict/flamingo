import { doNames } from "@flamingo/protocol";
import { orgMemberOnly, resolveAuthFromBouncerSession } from "../auth.ts";
import type { Env } from "../env.ts";
import { requireApiSession } from "./shared.ts";

const LIST_PATH = "/api/console/embedding-apps";

/**
 * Settings → Connections: the apps the signed-in member lets show their Flamingo pages
 * (`embed/grants.ts`), and ending an app's access (`DELETE ?origin=`).
 */
export async function handleConsoleEmbeddingAppsRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== LIST_PATH || (request.method !== "GET" && request.method !== "DELETE")) return null;
  const session = await requireApiSession(request, env, "manage the apps that show your pages");
  const auth = orgMemberOnly(await resolveAuthFromBouncerSession(env, session));
  const member = env.MEMBER_DO.getByName(doNames.member(auth.orgId, auth.uid!));
  const body =
    request.method === "GET"
      ? { apps: await member.listEmbeddingApps() }
      : { ok: true, revoked: await member.revokeEmbeddingApp(url.searchParams.get("origin") ?? "") };
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}
