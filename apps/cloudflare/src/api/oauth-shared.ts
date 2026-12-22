import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import { resolveAuthContext, resolveAuthFromBouncerSession } from "../auth.ts";
import type { FlamingoSession } from "../bouncer.ts";
import type { Env } from "../env.ts";
import { isPositivelySameOrigin } from "../http.ts";
import { requireFlamingoSignIn } from "../trusted-issuers/issuers.ts";

/** The string parameters of an OAuth request, sent as a form or as JSON. */
export async function readOAuthParams(request: Request): Promise<Record<string, string | undefined>> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (ct.includes("application/json")) {
    const raw = (await request.json()) as Record<string, unknown>;
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  return Object.fromEntries(new URLSearchParams(await request.text()));
}

/**
 * Who is approving access for a client: the person signed in to this browser, or the holder of
 * `token`. Refuses requests other sites make with the browser's session, and impersonated users.
 * Refuses users a trusted issuer vouches for: what they approved would outlast its word for them.
 */
export async function resolveApprover(
  env: Env,
  request: Request,
  url: URL,
  input: {
    session: FlamingoSession | null;
    token: string | null;
    orgId?: string;
    databaseId?: string;
    sessionId?: string;
  },
): Promise<{ auth: AuthContext; uid: string }> {
  const { session, token, orgId, databaseId, sessionId } = input;
  const browserSession = token ? null : session;
  if (browserSession && !isPositivelySameOrigin(request, url)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      "Cross-origin OAuth authorization requests using a browser session are not allowed.",
      { hint: "Approve OAuth consent from the Flamingo authorization page on this origin." },
    );
  }
  if (browserSession?.impersonating) throw impersonatingError();

  const auth = browserSession
    ? await resolveAuthFromBouncerSession(env, browserSession, { orgId, databaseId, sessionId })
    : await resolveAuthContext(env, { orgId, token, origin: url.origin, databaseId, sessionId });
  if (!auth.uid) {
    throw new FlamingoError("UNAUTHENTICATED", "User authentication required to approve OAuth consent.");
  }
  if (auth.claims?.act !== undefined && auth.claims.act !== null) throw impersonatingError();
  requireFlamingoSignIn(env, auth, "Approving access for a client");
  return { auth, uid: auth.uid };
}

function impersonatingError(): FlamingoError {
  return new FlamingoError("FORBIDDEN_SCOPE", "Cannot approve OAuth authorization while impersonating.", {
    hint: "Stop impersonating first.",
  });
}
