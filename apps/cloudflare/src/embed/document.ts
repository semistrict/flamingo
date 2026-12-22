import { EMBED_PARAMETER } from "@flamingo/protocol";
import { EMBED_SCRIPT_URL } from "../sites/bundles.ts";
import { escapeHtml } from "../sites/pages/shared.ts";
import type { ParsedSiteRoute } from "../sites/routing.ts";
import { embedCsp } from "../sites/security.ts";
import { EMBED_ORGANIZATION_ATTRIBUTE } from "./wire.ts";

/** Whether a site URL asks for the page inside another app. */
export function isEmbedRequest(url: URL): boolean {
  return url.searchParams.get(EMBED_PARAMETER) === "1";
}

/**
 * The document of an embedded page's frame. The same for everyone and every page: any site may
 * frame it, so it is served without looking at cookies or at whether the page exists. Its script
 * finds out who is embedding it, and asks for the page as the viewer that app vouches for.
 */
export function serveEmbedDocument(
  request: Request,
  url: URL,
  site: Exclude<ParsedSiteRoute, { kind: "sandbox" }>,
): Response {
  const organization = site.kind === "canonical" ? ` ${EMBED_ORGANIZATION_ATTRIBUTE}="${escapeHtml(site.orgId)}"` : "";
  const html = `<!doctype html>
<html lang="en"${organization}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Flamingo</title>
<style>
html, body { margin: 0; height: 100%; overflow: hidden; background: transparent; }
iframe { position: fixed; inset: 0; width: 100%; height: 100%; border: 0; display: block; }
body:has(> flamingo-embed-screen) > iframe { visibility: hidden; }
</style>
</head>
<body>
<script src="${EMBED_SCRIPT_URL}" defer></script>
</body>
</html>
`;
  return new Response(request.method === "HEAD" ? null : html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": embedCsp(url),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
