import { FlamingoError, toFlamingoError } from "@flamingo/protocol";

/** The canonical error envelope response for any thrown error. */
export function jsonError(err: unknown, headers?: HeadersInit): Response {
  const flg = toFlamingoError(err);
  return Response.json(flg.toEnvelope(), { status: flg.status, headers });
}

export function bearerTokenFrom(request: Request): string | null {
  const h = request.headers.get("Authorization");
  return h?.startsWith("Bearer ") ? h.slice(7).trim() : null;
}

/* ----------------------------- Cookies ----------------------------- */

/** Browsers drop any cookie whose name plus value exceeds this many bytes. */
const MAX_COOKIE_PAIR_BYTES = 4096;

export function parseCookies(request: Request): Record<string, string> {
  const raw = request.headers.get("Cookie");
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

/** An `HttpOnly; SameSite=Lax` cookie; throws rather than emit one browsers would silently drop. */
export function buildCookieHeader(
  name: string,
  value: string,
  opts: { maxAge: number; secure: boolean; path?: string },
): string {
  const pair = `${name}=${encodeURIComponent(value)}`;
  if (pair.length > MAX_COOKIE_PAIR_BYTES) {
    throw new FlamingoError(
      "INTERNAL_ERROR",
      `Cookie '${name}' is ${pair.length} bytes; browsers drop cookies over ${MAX_COOKIE_PAIR_BYTES}.`,
    );
  }
  const parts = [pair, `Path=${opts.path ?? "/"}`, `Max-Age=${opts.maxAge}`, "HttpOnly", "SameSite=Lax"];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookieHeader(name: string, secure: boolean, path?: string): string {
  return buildCookieHeader(name, "", { maxAge: 0, secure, ...(path ? { path } : {}) });
}

/** For mutations: the browser says the request came from this origin (an absent `Origin` is not enough). */
export function isPositivelySameOrigin(request: Request, url: URL): boolean {
  return request.headers.get("Origin") === url.origin || request.headers.get("Sec-Fetch-Site") === "same-origin";
}

/** Whether a request comes from this origin's own pages (or carries no `Origin`, e.g. a top-level GET). */
export function isSameOriginRequest(request: Request, url: URL): boolean {
  const origin = request.headers.get("Origin");
  return origin === null || origin === url.origin;
}
