import { EMBED_CREDENTIAL_HEADER, FlamingoError } from "@flamingo/protocol";
import { grantForAssertion } from "../embed/grants.ts";
import { openEmbeddedPage } from "../embed/open-page.ts";
import { EMBED_GRANT_PATH, EMBED_OPEN_PATH } from "../embed/wire.ts";
import type { Env } from "../env.ts";
import { readBoundedBytes } from "../http.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";

const MAX_BODY_BYTES = 16 * 1024;

/**
 * Pages shown inside other apps: access for the viewer an app's trusted issuer vouches for, and
 * opening the page. Nothing here reads cookies: everything a frame calls goes by what it sends.
 */
export async function handleEmbedRequest(
  request: Request,
  env: Env,
  url: URL,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  if (url.pathname === EMBED_GRANT_PATH) {
    const { organization, origin, assertion } = await readBody(request);
    return answer(await grantForAssertion(env, { organization, origin, assertion }, resolvePrimaryOrigin(env, url)));
  }
  if (url.pathname === EMBED_OPEN_PATH) {
    const credential = request.headers.get(EMBED_CREDENTIAL_HEADER);
    if (!credential) throw new FlamingoError("UNAUTHENTICATED", "Nobody has vouched for this page's viewer.");
    const page = await readBody(request);
    return answer(await openEmbeddedPage(env, { url: page.url, credential, origin: url.origin, ctx }));
  }
  return null;
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const bytes = await readBoundedBytes(request.body, MAX_BODY_BYTES);
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes!));
    if (typeof body === "object" && body !== null) return body as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new FlamingoError("INVALID_QUERY", "The request body must be a small JSON object.");
}

function answer(body: unknown): Response {
  return Response.json(body, { headers: { "Cache-Control": "no-store" } });
}
