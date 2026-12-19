import { appendResponseHeader } from "@tanstack/react-start/server";
import type { Env } from "@/env.ts";
import { readBouncerSession, type FlamingoSession } from "@/bouncer.ts";

const sessionCache = new WeakMap<Request, Promise<FlamingoSession | null>>();

/**
 * Read the browser session in a server function. A refreshed session cookie goes out with the
 * server function's response, so the session may be refreshed here.
 * Deduplicated per `Request` object so parent and child SSR loaders share one verification.
 */
export function readServerFnSession(request: Request, env: Env): Promise<FlamingoSession | null> {
  const cached = sessionCache.get(request);
  if (cached) return cached;
  const pending = (async () => {
    try {
      const { session, setCookie } = await readBouncerSession(request, env, { refresh: true });
      if (setCookie.length > 0) appendResponseHeader("Set-Cookie", setCookie);
      return session;
    } catch (err) {
      sessionCache.delete(request);
      throw err;
    }
  })();
  sessionCache.set(request, pending);
  return pending;
}
