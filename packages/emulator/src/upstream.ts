import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { renderSiteThemeHeadMarkup, type OrgThemeRecord, type SiteThemeMode } from "@flamingo/protocol";
import { WebSocket as NodeWs } from "ws";
import { WORKER_RUNTIME } from "./runtime/load-worker.ts";

/**
 * Proxies `/sandbox/<token>/*` requests (and local dev-server WebSockets like Vite HMR)
 * to a local frontend dev server (e.g. `http://localhost:5173`) while keeping the exact
 * Flamingo Shell + sandboxed iframe + `postMessage` / `MessagePort` contract intact.
 */

/** Flamingo's own addresses that modules can be at. */
const FLAMINGO_MODULE_PREFIXES = ["/__flamingo/", "/npm/", "/sandbox/"];
/** Google Fonts. All else in `/fonts/` is the site's. */
const FLAMINGO_FONT_PREFIXES = ["/fonts/css", "/fonts/icon", "/fonts/s/", "/fonts/l/"];

function isReservedFlamingoPath(path: string): boolean {
  return [...FLAMINGO_MODULE_PREFIXES, ...FLAMINGO_FONT_PREFIXES].some((prefix) => path.startsWith(prefix));
}

function rewriteRootRelativePath(path: string, sandboxBase: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || isReservedFlamingoPath(path)) {
    return path;
  }
  return `${sandboxBase}${path}`;
}

/**
 * Rewrite root-relative URLs in the elements of proxied HTML (`/@vite/client`, `/src/main.tsx`,
 * stylesheets) so that they load through `/sandbox/<token>/...`, while Flamingo's own (`/__flamingo/*`)
 * keep loading from the emulator's root.
 */
export function rewriteUpstreamHtml(html: string, sandboxBase: string): string {
  return html.replace(
    /(\b(?:src|href)\s*=\s*)(["'])(\/[^"']*)\2/gi,
    (_full, prefix: string, quote: string, path: string) =>
      `${prefix}${quote}${rewriteRootRelativePath(path, sandboxBase)}${quote}`,
  );
}

/**
 * Does for every import of the page's modules what {@link rewriteUpstreamHtml} does for its
 * elements, also for addresses that are only known when the code runs, such as those Vite loads
 * changed modules from. The longest key that fits wins, so `/` stands for all but the others.
 */
export function upstreamImportMap(sandboxBase: string): string {
  const own = FLAMINGO_MODULE_PREFIXES.map((prefix) => [prefix, prefix]);
  const imports = Object.fromEntries([["/", `${sandboxBase}/`], ...own]);
  return `<script type="importmap">${JSON.stringify({ imports })}</script>`;
}

/**
 * Rewrite the root-relative files that modules name in strings: an imported image is a module that
 * exports its address, and an imported stylesheet one that holds its text.
 */
export function rewriteUpstreamJs(source: string, sandboxBase: string): string {
  return rewriteUpstreamCss(source, sandboxBase).replace(
    /(\bexport\s+default\s*)(["'])(\/[^"'\n]+)\2/g,
    (_full, prefix: string, quote: string, path: string) =>
      `${prefix}${quote}${rewriteRootRelativePath(path, sandboxBase)}${quote}`,
  );
}

/** Rewrite `url("/img/background.png")`, also with its quotes escaped, as in a JavaScript string. */
export function rewriteUpstreamCss(source: string, sandboxBase: string): string {
  return source.replace(
    /(\burl\(\s*(?:\\?["'])?)(\/[^"'()\\\s]+)/g,
    (_full, open: string, path: string) => `${open}${rewriteRootRelativePath(path, sandboxBase)}`,
  );
}

function buildUpstreamSandboxCsp(embed: boolean, upstreamUrl: URL, emulatorOrigin: string): string {
  const base = WORKER_RUNTIME.sandboxCsp(embed);
  const wsUpstream = upstreamUrl.origin.replace(/^http/, "ws");
  const wsEmulator = emulatorOrigin.replace(/^http/, "ws");
  // Relax ONLY `connect-src` for local dev HMR websockets; every other sandbox restriction remains intact.
  return base.replace("connect-src 'none'", `connect-src ${wsEmulator} ${wsUpstream} ${upstreamUrl.origin}`);
}

export async function serveUpstreamSandboxRequest(
  upstreamBase: string,
  emulatorOrigin: string,
  input: {
    request: Request;
    sandbox: { auth: unknown; orgId: string; siteId: string; hideChrome?: boolean; embed?: boolean };
    token: string;
    route: string;
    search: string;
    themeRecord: unknown;
    themeMode: string;
    injectPageBridge: boolean;
    injectHtml: (html: string, themeMarkup: string) => string;
  },
): Promise<Response> {
  const upstreamUrl = new URL(upstreamBase);
  const targetPath = input.route.startsWith("/") ? input.route : `/${input.route}`;
  const targetUrl = new URL(`${targetPath}${input.search}`, upstreamUrl);

  const forwardHeaders = new Headers();
  // By `Sec-Fetch-Dest` Vite knows the page at `/tasks` from the module `tasks.jsx`, imported without its extension.
  for (const name of ["Accept", "Accept-Language", "Sec-Fetch-Dest"]) {
    const value = input.request.headers.get(name);
    if (value) forwardHeaders.set(name, value);
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(targetUrl, {
      method: input.request.method,
      headers: forwardHeaders,
      redirect: "manual",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return new Response(
      `<!doctype html><meta charset="utf-8"><title>Upstream dev server unreachable</title>` +
        `<body style="font-family:system-ui,sans-serif;padding:24px">` +
        `<h2>Upstream dev server unreachable</h2>` +
        `<p>Could not connect to <code>${targetUrl.origin}</code>: ${message}</p>` +
        `<p>Make sure your local dev server is running (for example, <code>pnpm dev</code>).</p></body>`,
      {
        status: 502,
        headers: {
          ...WORKER_RUNTIME.SANDBOX_RESOURCE_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      },
    );
  }

  const sandboxBase = `/sandbox/${input.token}`;
  const headers = new Headers({
    ...WORKER_RUNTIME.SANDBOX_RESOURCE_HEADERS,
    "Content-Security-Policy": buildUpstreamSandboxCsp(Boolean(input.sandbox.embed), upstreamUrl, emulatorOrigin),
    "Cache-Control": "no-store",
  });

  const contentType = upstreamRes.headers.get("Content-Type") ?? "application/octet-stream";
  headers.set("Content-Type", contentType);

  const location = upstreamRes.headers.get("Location");
  if (location) {
    headers.set("Location", rewriteRootRelativePath(location, sandboxBase));
    return new Response(null, { status: upstreamRes.status, headers });
  }

  if (input.request.method === "HEAD") {
    return new Response(null, { status: upstreamRes.status, headers });
  }

  const lowerType = contentType.toLowerCase();
  if (lowerType.includes("text/html")) {
    const rawHtml = await upstreamRes.text();
    const rewritten = rewriteUpstreamHtml(rawHtml, sandboxBase);
    const themeMarkup = renderSiteThemeHeadMarkup(
      (input.themeRecord as OrgThemeRecord | null) ?? null,
      (input.themeMode as SiteThemeMode) ?? "inherit",
    );
    const finalHtml = input.injectHtml(rewritten, upstreamImportMap(sandboxBase) + themeMarkup);
    return new Response(finalHtml, { status: upstreamRes.status, headers });
  }

  if (
    lowerType.includes("javascript") ||
    lowerType.includes("ecmascript") ||
    lowerType.includes("typescript")
  ) {
    const rawJs = await upstreamRes.text();
    const rewritten = rewriteUpstreamJs(rawJs, sandboxBase);
    return new Response(rewritten, { status: upstreamRes.status, headers });
  }

  if (lowerType.includes("text/css")) {
    return new Response(rewriteUpstreamCss(await upstreamRes.text(), sandboxBase), { status: upstreamRes.status, headers });
  }

  return new Response(upstreamRes.body, { status: upstreamRes.status, headers });
}

/**
 * Proxy an incoming browser WebSocket upgrade (e.g. Vite HMR) to the local upstream dev server.
 */
export function proxyUpstreamWebSocket(
  clientWs: NodeWs,
  req: IncomingMessage,
  upstreamBase: string,
): void {
  const upstreamUrl = new URL(upstreamBase);
  const rawUrl = req.url ?? "/";
  // Strip `/sandbox/<token>` prefix if the HMR client connected under the sandbox path.
  const stripped = rawUrl.replace(/^\/sandbox\/[^/]+/, "") || "/";
  const wsTarget = new URL(stripped, upstreamUrl);
  wsTarget.protocol = upstreamUrl.protocol === "https:" ? "wss:" : "ws:";

  const protocols = req.headers["sec-websocket-protocol"]
    ?.split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  const upstreamWs = protocols?.length
    ? new NodeWs(wsTarget.toString(), protocols)
    : new NodeWs(wsTarget.toString());

  const pendingFromClient: Array<{ data: Buffer | string; isBinary: boolean }> = [];

  upstreamWs.on("open", () => {
    for (const item of pendingFromClient) {
      upstreamWs.send(item.data, { binary: item.isBinary });
    }
    pendingFromClient.length = 0;
  });

  upstreamWs.on("message", (data, isBinary) => {
    if (clientWs.readyState === clientWs.OPEN) {
      clientWs.send(data, { binary: isBinary });
    }
  });

  clientWs.on("message", (data, isBinary) => {
    const payload = isBinary
      ? Array.isArray(data)
        ? Buffer.concat(data)
        : data instanceof ArrayBuffer
          ? Buffer.from(new Uint8Array(data))
          : Buffer.from(data)
      : data.toString();
    if (upstreamWs.readyState === upstreamWs.OPEN) {
      upstreamWs.send(payload, { binary: isBinary });
    } else if (upstreamWs.readyState === upstreamWs.CONNECTING) {
      pendingFromClient.push({ data: payload, isBinary });
    }
  });

  const closeBoth = (code?: number, reason?: string) => {
    const safeCode = code && code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
    if (clientWs.readyState === clientWs.OPEN || clientWs.readyState === clientWs.CONNECTING) {
      clientWs.close(safeCode, reason);
    }
    if (upstreamWs.readyState === upstreamWs.OPEN || upstreamWs.readyState === upstreamWs.CONNECTING) {
      upstreamWs.close(safeCode, reason);
    }
  };

  upstreamWs.on("close", (code, reason) => closeBoth(code, reason.toString()));
  upstreamWs.on("error", () => closeBoth(1011, "Upstream WebSocket error"));
  clientWs.on("close", (code, reason) => closeBoth(code, reason.toString()));
  clientWs.on("error", () => closeBoth(1011, "Client WebSocket error"));
}

export function rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(`HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}
