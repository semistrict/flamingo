import { WORKER_RUNTIME } from "./runtime/load-worker.ts";

/** Answers a request for Flamingo's icon in the browser's tab, a static asset in Cloudflare; null when it is for something else. */
export function tabIconResponse(request: Request, url: URL): Response | null {
  const icon = WORKER_RUNTIME.TAB_ICONS[url.pathname];
  if (!icon || (request.method !== "GET" && request.method !== "HEAD")) return null;
  return new Response(request.method === "HEAD" ? null : new Uint8Array(icon), {
    headers: {
      "Content-Type": url.pathname.endsWith(".ico") ? "image/x-icon" : "image/png",
      "Cache-Control": "public, max-age=86400",
    },
  });
}
