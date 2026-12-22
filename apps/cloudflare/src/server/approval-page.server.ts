import { setResponseHeader } from "@tanstack/react-start/server";

/**
 * Headers of a page where people approve access: never cached, and never framed, so another site
 * cannot lay it under its own buttons (whatever the session cookie's `SameSite`).
 */
export function approvalPageHeaders(): void {
  setResponseHeader("Cache-Control", "no-store");
  setResponseHeader("Content-Security-Policy", "frame-ancestors 'none'");
}
