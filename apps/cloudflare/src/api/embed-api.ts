import { EMBED_CREDENTIAL_HEADER, FlamingoError } from "@flamingo/protocol";
import { handleEmbedApprovePage } from "../embed/approve-page.ts";
import { noSuchPage, openEmbeddedPage, siteAt } from "../embed/open-page.ts";
import { pollEmbedSignIn, startEmbedSignIn } from "../embed/sign-in.ts";
import { EMBED_OPEN_PATH, EMBED_SIGN_IN_PATH, EMBED_SIGN_IN_POLL_PATH } from "../embed/wire.ts";
import type { Env } from "../env.ts";
import { readBoundedBytes } from "../http.ts";
import { resolvePrimaryOrigin } from "../lib/site-url.ts";

const MAX_BODY_BYTES = 16 * 1024;

/**
 * Pages shown inside other apps: the sign-in their frame starts, the page where the viewer answers
 * it, and opening the page itself. Only that page reads cookies: everything a frame calls goes by
 * what it sends.
 */
export async function handleEmbedRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  const approvePage = await handleEmbedApprovePage(request, env, url);
  if (approvePage) return approvePage;
  if (!url.pathname.startsWith("/v1/embed/") || request.method !== "POST") return null;

  if (url.pathname === EMBED_SIGN_IN_PATH) {
    const body = await readBody(request);
    const site = await siteAt(env, body.url, url.origin);
    if (!site) throw noSuchPage();
    return answer(
      await startEmbedSignIn(env, { orgId: site.orgId, origin: body.origin }, resolvePrimaryOrigin(env, url)),
    );
  }
  if (url.pathname === EMBED_SIGN_IN_POLL_PATH) {
    return answer(await pollEmbedSignIn(env, (await readBody(request)).pollToken));
  }
  if (url.pathname === EMBED_OPEN_PATH) {
    const credential = request.headers.get(EMBED_CREDENTIAL_HEADER);
    if (!credential) throw new FlamingoError("UNAUTHENTICATED", "Sign in to Flamingo to see this page.");
    return answer(await openEmbeddedPage(env, { url: (await readBody(request)).url, credential, origin: url.origin }));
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
