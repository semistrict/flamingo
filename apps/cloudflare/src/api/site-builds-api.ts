import {
  doNames,
  FlamingoError,
  MAX_SITE_BUILD_UPLOAD_BYTES,
  parseInput,
  SiteBuildCommitSchema,
  SiteBuildCreateSchema,
} from "@flamingo/protocol";
import { resolveAuthContext } from "../auth.ts";
import type { Env } from "../env.ts";
import { bearerTokenFrom, decodePathSegment, methodNotAllowed, readBoundedBytes } from "../http.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";

/**
 * `POST /v1/orgs/:orgId/sites/:siteId/builds[/:buildId/(files|publish)]`: see `SiteBuildCreateSchema`.
 * `GET …/builds?commit=…`: whether a commit has its build already.
 */
const SITE_BUILDS_ROUTE_RE = /^\/v1\/orgs\/([^/]+)\/sites\/([^/]+)\/builds(?:\/([^/]+)\/(files|publish))?$/;

/** Room for a build of as many files as one may have, with long paths. */
const MAX_CREATE_BYTES = 24 * 1024 * 1024;

export async function handleSiteBuildsRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = SITE_BUILDS_ROUTE_RE.exec(url.pathname);
  if (!match) return null;
  const allowed = match[3] ? ["POST"] : ["GET", "POST"];
  if (!allowed.includes(request.method)) return methodNotAllowed(allowed.join(", "), request.method);

  const [orgId, siteId, buildId] = match.slice(1, 4).map((segment) => segment && decodePathSegment(segment));
  if (!orgId || !siteId || (match[3] && !buildId)) {
    throw new FlamingoError("INVALID_QUERY", "Invalid organization, site or build ID in the URL.");
  }
  const token = bearerTokenFrom(request);
  if (!token) {
    throw new FlamingoError("UNAUTHENTICATED", "A site's builds require `Authorization: Bearer <token>`.");
  }
  const auth = await resolveAuthContext(env, {
    orgId,
    databaseId: siteId,
    token,
    origin: resolvePrimaryOrigin(env, url),
  });
  const site = env.DATABASE_DO.getByName(doNames.site(orgId, siteId));

  if (request.method === "GET") {
    const commit = parseInput(SiteBuildCommitSchema, url.searchParams.get("commit"), "GET …/builds?commit=");
    return Response.json(await site.siteBuildOfCommit(auth, commit));
  }
  if (!buildId) {
    const build = parseInput(SiteBuildCreateSchema, await readJson(request), "POST …/builds");
    return Response.json(await site.createSiteBuild(auth, build), { status: 201 });
  }
  if (match[4] === "files") {
    const body = await readBody(request, MAX_SITE_BUILD_UPLOAD_BYTES, "Send the files in more requests.");
    return Response.json(await site.uploadSiteBuildFiles(auth, buildId, body));
  }
  return Response.json(await site.publishSiteBuild(auth, buildId));
}

async function readJson(request: Request): Promise<unknown> {
  const body = await readBody(request, MAX_CREATE_BYTES, "Deploy fewer files, or files with shorter paths.");
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch (cause) {
    throw new FlamingoError("INVALID_QUERY", "The request body is not valid JSON.", { cause });
  }
}

async function readBody(request: Request, maxBytes: number, hint: string): Promise<Uint8Array> {
  const body = await readBoundedBytes(request.body, maxBytes + 1);
  if (body) return body;
  throw new FlamingoError("ASSET_TOO_LARGE", `The request body is larger than ${maxBytes} bytes.`, { hint });
}
