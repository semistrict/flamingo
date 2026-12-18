import { doNames, FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { bearerTokenFrom, isSameOriginRequest } from "../http.ts";
import { resolveAuthContext, resolveAuthFromBouncerSession } from "../auth.ts";
import { readBouncerSession } from "../bouncer.ts";
import {
  installExtensionFromSource,
  installExtensionFromTarball,
  listEffectiveExtensions,
  listOrgExtensions,
  parseFeaturedExtensions,
} from "../extensions.ts";
import { SITE_REQUEST_HEADER } from "../sites/shell-config.ts";

const DB_EXTENSIONS_PATTERN = new URLPattern({
  pathname: "/v1/orgs/:orgId/dbs/:databaseId/extensions",
});
const ORG_EXTENSIONS_PATTERN = new URLPattern({
  pathname: "/v1/orgs/:orgId/extensions",
});

export async function handleExtensionsRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  // Generic Extensions API (database-scoped or org-wide: list, install from tarball or release URL, remove)
  const dbExtMatch = DB_EXTENSIONS_PATTERN.exec(url);
  const orgExtMatch = dbExtMatch ? null : ORG_EXTENSIONS_PATTERN.exec(url);
  if (dbExtMatch || orgExtMatch) {
    const orgId = decodeURIComponent((dbExtMatch ?? orgExtMatch)!.pathname.groups.orgId!);
    const databaseId = dbExtMatch ? decodeURIComponent(dbExtMatch.pathname.groups.databaseId!) : undefined;
    const scope: "database" | "org" = databaseId ? "database" : "org";
    const bearer = bearerTokenFrom(request);
    if (
      !bearer &&
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      request.headers.get(SITE_REQUEST_HEADER) !== "1" &&
      !isSameOriginRequest(request, url)
    ) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Cross-origin cookie write rejected.");
    }
    const session = bearer ? null : (await readBouncerSession(request, env, { refresh: true })).session;
    const auth = bearer
      ? await resolveAuthContext(env, {
          orgId,
          token: bearer,
          origin: url.origin,
          databaseId,
        })
      : session
        ? await resolveAuthFromBouncerSession(env, session, { orgId, databaseId })
        : (() => {
            throw new FlamingoError("UNAUTHENTICATED", "Sign in or provide a Bearer token to manage extensions.");
          })();

    if (request.method === "GET") {
      const extensions = databaseId
        ? await listEffectiveExtensions(env, orgId, databaseId)
        : await listOrgExtensions(env, orgId);
      return Response.json({
        extensions,
        featured: parseFeaturedExtensions(env),
      });
    }
    if (request.method === "POST") {
      const ct = (request.headers.get("Content-Type") ?? "").toLowerCase();
      if (ct.includes("application/json")) {
        const body = (await request.json().catch(() => ({}))) as {
          source?: string;
          sha256?: string;
        };
        if (typeof body.source !== "string" || !body.source.trim()) {
          throw new FlamingoError("INVALID_QUERY", "Missing 'source' (featured slug or https:// .tar.gz URL).");
        }
        const installed = await installExtensionFromSource(env, auth, {
          scope,
          databaseId,
          source: body.source,
          expectedSha256: typeof body.sha256 === "string" ? body.sha256 : undefined,
        });
        return Response.json(installed, { status: 201 });
      }
      // Raw `.tar.gz` binary upload (used by `npx @semistrict/flamingo extensions push ./dir`)
      const bytes = new Uint8Array(await request.arrayBuffer());
      const sourceUrl = request.headers.get("X-Flamingo-Extension-Source");
      const expectedSha256 = request.headers.get("X-Flamingo-Extension-Sha256") ?? undefined;
      const installed = await installExtensionFromTarball(env, auth, {
        scope,
        databaseId,
        tarball: bytes,
        sourceUrl,
        expectedSha256,
      });
      return Response.json(installed, { status: 201 });
    }
    if (request.method === "DELETE") {
      const body = (await request.json().catch(() => ({}))) as { extensionId?: string; id?: string };
      const extensionId =
        url.searchParams.get("id") ||
        (typeof body.extensionId === "string" ? body.extensionId : typeof body.id === "string" ? body.id : "");
      if (!extensionId.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Provide extensionId to remove.");
      }
      const res = databaseId
        ? await env.DATABASE_DO.getByName(doNames.database(orgId, databaseId)).removeExtension(
            auth,
            extensionId.trim(),
          )
        : await (async () => {
            if (auth.principalType !== "service" && !auth.member?.roles.includes("admin")) {
              throw new FlamingoError("FORBIDDEN_SCOPE", "Org-wide extensions require the 'admin' role.");
            }
            return env.ORG_DO.getByName(doNames.org(orgId)).removeExtension(extensionId.trim());
          })();
      return Response.json(res);
    }
    return new Response("Method Not Allowed", { status: 405 });
  }
  return null;
}
