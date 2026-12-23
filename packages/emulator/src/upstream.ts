import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { renderSiteThemeHeadMarkup, type OrgThemeRecord, type PageThemeMode } from "@flamingo/protocol";
import { WebSocket as NodeWs } from "ws";
import { WORKER_RUNTIME } from "./runtime/load-worker.ts";

/**
 * Proxies `/sandbox/<token>/*` requests (and local dev-server WebSockets like Vite HMR)
 * to a local frontend dev server (e.g. `http://localhost:5173`) while keeping the exact
 * Flamingo Shell + sandboxed iframe + `postMessage` / `MessagePort` contract intact.
 */

const FLAMINGO_RESERVED_PREFIXES = ["/__flamingo/", "/npm/", "/fonts/", "/sandbox/"];

function isReservedFlamingoPath(path: string): boolean {
  return FLAMINGO_RESERVED_PREFIXES.some((prefix) => path.startsWith(prefix));
}

function rewriteRootRelativePath(path: string, sandboxBase: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || isReservedFlamingoPath(path)) {
    return path;
  }
  return `${sandboxBase}${path}`;
}

/**
 * Rewrite root-relative Vite/dev-server URLs inside proxied HTML so module scripts,
 * `/@vite/client`, `/src/*`, `/node_modules/*`, and stylesheets resolve through `/sandbox/<token>/...`
 * while `/__flamingo/*`, `/npm/*`, and `/fonts/*` keep resolving directly from the emulator origin.
 */
export function rewriteUpstreamHtml(html: string, sandboxBase: string): string {
  return html.replace(
    /(\b(?:src|href)\s*=\s*)(["'])(\/[^"']*)\2/gi,
    (_full, prefix: string, quote: string, path: string) =>
      `${prefix}${quote}${rewriteRootRelativePath(path, sandboxBase)}${quote}`,
  );
}

/**
 * Rewrite root-relative ESM import specifiers emitted by Vite dev server (e.g.
 * `import "/@vite/client"`, `from "/src/main.tsx"`, `import("/node_modules/...")`)
 * to load through `/sandbox/<token>/...`.
 */
export function rewriteUpstreamJs(source: string, sandboxBase: string): string {
  return source
    .replace(
      /(\b(?:from|import)\s*)(["'])(\/[^"'\n]+)\2/g,
      (_full, prefix: string, quote: string, path: string) =>
        `${prefix}${quote}${rewriteRootRelativePath(path, sandboxBase)}${quote}`,
    )
    .replace(
      /(\bimport\s*\(\s*)(["'])(\/[^"'\n]+)\2(\s*\))/g,
      (_full, open: string, quote: string, path: string, close: string) =>
        `${open}${quote}${rewriteRootRelativePath(path, sandboxBase)}${quote}${close}`,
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
    sandbox: { auth: unknown; orgId: string; databaseId: string; hideChrome?: boolean; embed?: boolean };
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
  const accept = input.request.headers.get("Accept");
  if (accept) forwardHeaders.set("Accept", accept);
  const acceptLang = input.request.headers.get("Accept-Language");
  if (acceptLang) forwardHeaders.set("Accept-Language", acceptLang);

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
      (input.themeMode as PageThemeMode) ?? "inherit",
    );
    const finalHtml = input.injectHtml(rewritten, themeMarkup);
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
