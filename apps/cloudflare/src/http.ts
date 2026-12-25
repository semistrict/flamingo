import { FlamingoError, toFlamingoError } from "@flamingo/protocol";

/** The canonical error envelope response for any thrown error. */
export function jsonError(err: unknown, headers?: HeadersInit): Response {
  const flg = toFlamingoError(err);
  return Response.json(flg.toEnvelope(), { status: flg.status, headers });
}

/** The envelope for a method an endpoint does not take. `allow`: the ones it does. */
export function methodNotAllowed(allow: string, method: string): Response {
  return Response.json(
    {
      error: {
        code: "METHOD_NOT_ALLOWED",
        message: `HTTP method '${method}' is not allowed on this endpoint.`,
        retryable: false,
        details: { method, allow },
        hint: `Use one of the allowed methods: ${allow}.`,
      },
    },
    {
      status: 405,
      headers: {
        Allow: allow,
        "Cache-Control": "no-store",
      },
    },
  );
}

/** A segment of a URL's path, decoded; `null` when it is not valid. */
export function decodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function bearerTokenFrom(request: Request): string | null {
  const h = request.headers.get("Authorization");
  if (!h) return null;
  const match = /^Bearer\s+(.+)$/i.exec(h.trim());
  return match ? match[1]!.trim() || null : null;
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
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (origin !== null && origin !== url.origin) return false;
  if (fetchSite !== null && fetchSite !== "same-origin") return false;
  return origin === url.origin || fetchSite === "same-origin";
}

/** Whether a request comes from this origin's own pages (or carries no `Origin`, e.g. a top-level GET). */
export function isSameOriginRequest(request: Request, url: URL): boolean {
  const origin = request.headers.get("Origin");
  return origin === null || origin === url.origin;
}

/** Read at most `limit` bytes of a body as text, cancelling the rest (bodies may be huge or endless). */
export async function readBoundedText(res: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (size < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  if (size >= limit) {
    truncated = true;
    await reader.cancel();
  }
  const bytes = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.byteLength - offset);
    bytes.set(part, offset);
    offset += part.byteLength;
    if (offset >= bytes.byteLength) break;
  }
  return { text: new TextDecoder().decode(bytes), truncated };
}

/**
 * Read a stream into one buffer while its cumulative size stays strictly below
 * `maxExclusiveBytes`; cancels the stream and returns `null` as soon as that limit is reached.
 */
export async function readBoundedBytes(
  body: ReadableStream<Uint8Array> | null,
  maxExclusiveBytes: number,
): Promise<Uint8Array | null> {
  if (maxExclusiveBytes <= 0) {
    await body?.cancel();
    return null;
  }
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      size += value.byteLength;
      if (size >= maxExclusiveBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
