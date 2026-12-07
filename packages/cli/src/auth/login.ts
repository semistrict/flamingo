import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { auth } from "@modelcontextprotocol/client";
import { FlamingoError } from "@flamingo/protocol";
import type { CredentialStore } from "./credential-store.ts";
import { CliOAuthProvider, registeredRedirectUrl } from "./oauth-provider.ts";

const CALLBACK_PATH = "/callback";

const CALLBACK_PAGE = `<!doctype html><meta charset="utf-8"><title>Flamingo CLI</title>
<body style="font:16px system-ui;margin:4rem auto;max-width:28rem;text-align:center">
<p>🦩 You can close this tab and return to the terminal.</p></body>`;

/** A loopback HTTP server (RFC 8252) that receives one authorization response. */
interface LoopbackCallback {
  redirectUrl: string;
  /** The callback's query parameters. */
  received: Promise<URLSearchParams>;
  close(): void;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/** Listen on `preferredPort` (the one the client registered) when free, else on any port. */
async function startLoopbackCallback(preferredPort: number | undefined): Promise<LoopbackCallback> {
  let deliver!: (params: URLSearchParams) => void;
  const received = new Promise<URLSearchParams>((resolve) => (deliver = resolve));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(CALLBACK_PAGE);
    deliver(url.searchParams);
  });
  let port: number;
  try {
    port = await listen(server, preferredPort ?? 0);
  } catch {
    port = await listen(server, 0);
  }
  return {
    redirectUrl: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    received,
    close: () => server.close(),
  };
}

/** Open `url` in the user's browser (best effort: the URL is also printed). */
export function openBrowser(url: string): void {
  if (process.env.VITEST) return;
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}

export interface LoginOptions {
  /** The server's MCP endpoint (the protected resource). */
  mcpUrl: string;
  store: CredentialStore;
  /** Show the user the authorization URL. */
  showAuthorizationUrl(url: URL): void;
}

/**
 * Sign in with OAuth 2.1 (authorization code + PKCE): discover the authorization server from
 * the MCP endpoint's protected resource metadata, register the CLI as a client if needed, have
 * the user approve in their browser, and store the tokens.
 */
export async function login({ mcpUrl, store, showAuthorizationUrl }: LoginOptions): Promise<void> {
  const stored = await store.get(mcpUrl);
  const registered = registeredRedirectUrl(stored.client);
  const callback = await startLoopbackCallback(registered ? Number(new URL(registered).port) : undefined);
  try {
    // A registration is bound to its redirect URI: register again when the port changed.
    if (registered !== callback.redirectUrl) await store.update(mcpUrl, () => ({}));
    else await store.update(mcpUrl, ({ client }) => ({ client }));

    const provider = await CliOAuthProvider.load(store, mcpUrl, {
      redirectUrl: callback.redirectUrl,
      openAuthorizationUrl: showAuthorizationUrl,
    });
    if ((await auth(provider, { serverUrl: mcpUrl })) === "AUTHORIZED") return;

    const params = await callback.received;
    const error = params.get("error");
    if (error) {
      throw new FlamingoError("UNAUTHENTICATED", `Sign-in failed: ${params.get("error_description") ?? error}`);
    }
    const code = params.get("code");
    if (!code || params.get("state") !== provider.expectedState) {
      throw new FlamingoError("UNAUTHENTICATED", "Sign-in failed: the authorization response does not match this login.");
    }
    await auth(provider, { serverUrl: mcpUrl, authorizationCode: code, iss: params.get("iss") ?? undefined });
  } finally {
    callback.close();
  }
}
