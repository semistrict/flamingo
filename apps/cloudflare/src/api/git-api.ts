import { gunzipSync } from "node:zlib";
import type { GitService } from "@flamingo/core/git";
import { doNames, FlamingoError, toFlamingoError } from "@flamingo/protocol";
import { resolveAuthContext } from "../auth.ts";
import type { Env } from "../env.ts";
import { bearerTokenFrom } from "../http.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";

/**
 * Git Smart HTTP v2 / v1 endpoint for per-database hosted Git repositories:
 *  - `GET  /v1/orgs/:orgId/dbs/:databaseId/git[.git]/info/refs?service=git-upload-pack|git-receive-pack`
 *  - `POST /v1/orgs/:orgId/dbs/:databaseId/git[.git]/git-upload-pack`
 *  - `POST /v1/orgs/:orgId/dbs/:databaseId/git[.git]/git-receive-pack`
 *
 * Authenticates via standard `Authorization: Bearer <token>` OR Git HTTP `Authorization: Basic`
 * (using the Basic password, or username when password is empty, as a Flamingo OAuth token or API key).
 */

const GIT_ROUTE_RE =
  /^\/v1\/orgs\/([^/]+)\/dbs\/([^/]+)\/git(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Extract a Flamingo bearer token or Git HTTP Basic credential from `Authorization`. */
function gitTokenFrom(request: Request): string | null {
  const bearer = bearerTokenFrom(request);
  if (bearer) return bearer;

  const header = request.headers.get("Authorization")?.trim();
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
    const colon = decoded.indexOf(":");
    if (colon === -1) return decoded.trim() || null;
    const user = decoded.slice(0, colon).trim();
    const pass = decoded.slice(colon + 1).trim();
    return pass || user || null;
  } catch {
    return null;
  }
}

function unauthorizedGitResponse(message = "Authentication required for Flamingo Git repository."): Response {
  return new Response(message, {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="Flamingo Git"',
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function readGitRequestBody(request: Request): Promise<Uint8Array> {
  const raw = new Uint8Array(await request.arrayBuffer());
  const encoding = request.headers.get("Content-Encoding")?.trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") {
    const inflated = gunzipSync(raw);
    return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  }
  return raw;
}

export function gitRemoteUrlFor(origin: string, orgId: string, databaseId: string): string {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return `${cleanOrigin}/v1/orgs/${encodeURIComponent(orgId)}/dbs/${encodeURIComponent(databaseId)}/git`;
}

export async function handleGitRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = GIT_ROUTE_RE.exec(url.pathname);
  if (!match) return null;

  const orgId = decodeSegment(match[1]!);
  const databaseId = decodeSegment(match[2]!);
  const endpoint = match[3] as "info/refs" | "git-upload-pack" | "git-receive-pack";
  if (!orgId || !databaseId) {
    throw new FlamingoError("INVALID_QUERY", "Invalid orgId or databaseId in Git URL.");
  }

  const token = gitTokenFrom(request);
  if (!token) {
    return unauthorizedGitResponse();
  }

  let auth;
  try {
    auth = await resolveAuthContext(env, {
      orgId,
      databaseId,
      token,
      origin: resolvePrimaryOrigin(env, url),
    });
  } catch (err) {
    const flg = toFlamingoError(err);
    if (flg.code === "UNAUTHENTICATED" || flg.code === "TOKEN_EXPIRED") {
      return unauthorizedGitResponse(flg.message);
    }
    throw err;
  }

  const dbStub = env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
  const gitProtocol = request.headers.get("Git-Protocol");

  if (endpoint === "info/refs") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    const service = url.searchParams.get("service");
    if (service !== "git-upload-pack" && service !== "git-receive-pack") {
      return new Response("Smart HTTP Git service parameter required (?service=git-upload-pack|git-receive-pack).", {
        status: 400,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    const reply = await dbStub.gitInfoRefs(auth, service as GitService, gitProtocol);
    return new Response(request.method === "HEAD" ? null : new Uint8Array(reply.body), {
      status: 200,
      headers: {
        "Content-Type": reply.contentType,
        "Cache-Control": "no-cache, no-store, max-age=0, must-revalidate",
      },
    });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }

  const body = await readGitRequestBody(request);
  const reply =
    endpoint === "git-upload-pack"
      ? await dbStub.gitUploadPack(auth, body, gitProtocol)
      : await dbStub.gitReceivePack(auth, body);

  return new Response(new Uint8Array(reply.body), {
    status: 200,
    headers: {
      "Content-Type": reply.contentType,
      "Cache-Control": "no-cache, no-store, max-age=0, must-revalidate",
    },
  });
}
