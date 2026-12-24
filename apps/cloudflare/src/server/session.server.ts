import { appendResponseHeader } from "@tanstack/react-start/server";
import type { AuthContext } from "@flamingo/protocol";
import { resolveAuthFromBouncerSession } from "../auth.ts";
import type { Env } from "@/env.ts";
import type { FlamingoSession } from "@/bouncer.ts";
import { readSignInSession, SignInSessionError } from "@/sign-in/index.ts";

const sessionCache = new WeakMap<Request, Promise<FlamingoSession | null>>();
const authCache = new WeakMap<
  Request,
  { orgId: string; userId: string; promise: Promise<AuthContext> }
>();

/**
 * Read the browser session in a server function. A refreshed session cookie goes out with the
 * server function's response, so the session may be refreshed here.
 * Pages wait for that only when they must; pass `refresh: true` before granting lasting access.
 * Deduplicated per `Request` object so parent and child SSR loaders share one verification, the
 * first caller's: use one `refresh` throughout a request.
 */
export function readServerFnSession(
  request: Request,
  env: Env,
  refresh: true | "if-expired" = "if-expired",
): Promise<FlamingoSession | null> {
  const cached = sessionCache.get(request);
  if (cached) return cached;
  const pending = (async () => {
    try {
      const { session, setCookie } = await readSignInSession(request, env, { refresh });
      if (setCookie.length > 0) appendResponseHeader("Set-Cookie", setCookie);
      return session;
    } catch (err) {
      if (err instanceof SignInSessionError && err.setCookie.length > 0) {
        appendResponseHeader("Set-Cookie", err.setCookie);
      }
      sessionCache.delete(request);
      throw err;
    }
  })();
  sessionCache.set(request, pending);
  return pending;
}

/**
 * Resolve `AuthContext` from a verified `FlamingoSession` inside a server function.
 * Deduplicated per `Request` (matching `session.orgId` and `session.userId`) so parent and child
 * SSR loaders (e.g. `/console/settings` + `/console/settings/$section`) share one `MemberDO`/`OrgDO` roundtrip.
 */
export function resolveServerFnAuth(
  request: Request,
  env: Env,
  session: FlamingoSession,
): Promise<AuthContext> {
  const cached = authCache.get(request);
  if (cached && cached.orgId === session.orgId && cached.userId === session.userId) {
    return cached.promise;
  }
  const entry: { orgId: string; userId: string; promise: Promise<AuthContext> } = {
    orgId: session.orgId,
    userId: session.userId,
    promise: null as unknown as Promise<AuthContext>,
  };
  entry.promise = resolveAuthFromBouncerSession(env, session).catch((err) => {
    if (authCache.get(request) === entry) {
      authCache.delete(request);
    }
    throw err;
  });
  authCache.set(request, entry);
  return entry.promise;
}
