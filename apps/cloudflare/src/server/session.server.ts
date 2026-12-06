import { appendResponseHeader } from "@tanstack/react-start/server";
import type { Env } from "@/env.ts";
import { readBouncerSession, type FlamingoSession } from "@/bouncer.ts";

/**
 * Read the browser session in a server function. A refreshed session cookie goes out with the
 * server function's response, so the session may be refreshed here.
 */
export async function readServerFnSession(request: Request, env: Env): Promise<FlamingoSession | null> {
  const { session, setCookie } = await readBouncerSession(request, env, { refresh: true });
  if (setCookie.length > 0) appendResponseHeader("Set-Cookie", setCookie);
  return session;
}
