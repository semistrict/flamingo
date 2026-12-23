import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BouncerError, createTemporaryAccount, DEFAULT_BOUNCER_ISSUER } from "@bouncer/client/device";
import { auth } from "@modelcontextprotocol/client";
import { FlamingoError, FLAMINGO_MCP_SCOPES, FLAMINGO_ADMIN_SCOPES } from "@flamingo/protocol";
import type { CredentialStore, TemporaryAccountMetadata } from "./credential-store.ts";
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
  connections?: boolean;
  /** The server's MCP endpoint (the protected resource). */
  mcpUrl: string;
  store: CredentialStore;
  /** Show the user the authorization URL. */
  showAuthorizationUrl(url: URL): void;
  /** Custom fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
}

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: unknown;
  flamingo_client_id?: unknown;
}

async function fetchProtectedResourceMetadata(
  mcpUrl: string,
  fetchImpl: typeof globalThis.fetch,
): Promise<ProtectedResourceMetadata | null> {
  const parsed = new URL(mcpUrl);
  const origin = parsed.origin;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  const candidates = [
    ...(pathname ? [`${origin}/.well-known/oauth-protected-resource${pathname}`] : []),
    `${origin}/.well-known/oauth-protected-resource`,
  ];
  for (const url of candidates) {
    try {
      const res = await fetchImpl(url, { headers: { Accept: "application/json" } });
      if (!res.ok) continue;
      const body = (await res.json().catch(() => null)) as ProtectedResourceMetadata | null;
      if (body && typeof body === "object") return body;
    } catch {
      // Ignore discovery fetch errors here; `@modelcontextprotocol/client`'s auth() handles errors.
    }
  }
  return null;
}

function resolvePreRegisteredScopes(metadata: ProtectedResourceMetadata, connections?: boolean): string {
  const rawScopes = Array.isArray(metadata.scopes_supported)
    ? metadata.scopes_supported
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim())
    : [];
  if (rawScopes.length === 0) return "openid offline_access";
  const filtered = connections ? rawScopes : rawScopes.filter((s) => s !== "connections:manage");
  return (filtered.length > 0 ? filtered : rawScopes).join(" ");
}

/**
 * Sign in with OAuth 2.1 (authorization code + PKCE): discover the authorization server from
 * the MCP endpoint's protected resource metadata, use its pre-registered `flamingo_client_id`
 * when published or register the CLI as a client otherwise, have the user approve in their
 * browser, and store the tokens.
 */
export async function login(options: LoginOptions): Promise<void> {
  return options.store.withLock((store) => loginLocked({ ...options, store }));
}

async function loginLocked({ mcpUrl, store, showAuthorizationUrl, connections, fetch: fetchOpt }: LoginOptions): Promise<void> {
  const fetchImpl = fetchOpt ?? globalThis.fetch;
  const [stored, metadata] = await Promise.all([
    store.get(mcpUrl),
    fetchProtectedResourceMetadata(mcpUrl, fetchImpl),
  ]);
  const preRegisteredClientId =
    typeof metadata?.flamingo_client_id === "string" && metadata.flamingo_client_id.trim()
      ? metadata.flamingo_client_id.trim()
      : null;

  const registered = registeredRedirectUrl(stored.client);
  const callback = await startLoopbackCallback(registered ? Number(new URL(registered).port) : undefined);
  try {
    let scope: string;
    if (preRegisteredClientId) {
      // Pre-registered public client published by the server: skip dynamic client registration
      // and request the scopes advertised in protected-resource metadata.
      const issuer = metadata?.authorization_servers?.[0]?.trim().replace(/\/+$/, "");
      await store.update(mcpUrl, () => ({
        client: {
          client_id: preRegisteredClientId,
          redirect_uris: [callback.redirectUrl],
          ...(issuer ? { issuer } : {}),
        },
      }));
      scope = resolvePreRegisteredScopes(metadata!, connections);
    } else {
      // Re-register if the callback port or explicitly delegated scopes changed.
      const hadManagement = stored.client && "scope" in stored.client && stored.client.scope?.split(" ").includes("connections:manage");
      if (registered !== callback.redirectUrl || Boolean(hadManagement) !== Boolean(connections)) await store.update(mcpUrl, () => ({}));
      else await store.update(mcpUrl, ({ client }) => ({ client }));
      scope = ["openid", "offline_access", ...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES,
        ...(connections ? ["connections:manage"] : [])].join(" ");
    }

    const provider = await CliOAuthProvider.load(store, mcpUrl, {
      redirectUrl: callback.redirectUrl,
      openAuthorizationUrl: showAuthorizationUrl,
    });
    const authOpts = fetchOpt ? { fetchFn: fetchOpt } : {};
    if ((await auth(provider, { serverUrl: mcpUrl, scope, ...authOpts })) === "AUTHORIZED") return;

    const params = await callback.received;
    const error = params.get("error");
    if (error) {
      throw new FlamingoError("UNAUTHENTICATED", `Sign-in failed: ${params.get("error_description") ?? error}`);
    }
    const code = params.get("code");
    if (!code || params.get("state") !== provider.expectedState) {
      throw new FlamingoError("UNAUTHENTICATED", "Sign-in failed: the authorization response does not match this login.");
    }
    await auth(provider, { serverUrl: mcpUrl, scope, authorizationCode: code, iss: params.get("iss") ?? undefined, ...authOpts });
  } finally {
    callback.close();
  }
}

export interface TemporaryLoginOptions {
  /** The server's MCP endpoint (the protected resource). */
  mcpUrl: string;
  store: CredentialStore;
  /** Optional initial temporary workspace name (1–80 chars). */
  workspaceName?: string;
  /** Optional agent/CLI label shown on Bouncer's `/claim` page (1–80 chars). */
  agentName?: string;
  /** Optional Bouncer issuer override (used when the server is a private app without RFC 9728 metadata). */
  issuer?: string;
  /** Custom fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
  /** Optional abort signal to cancel challenge, PoW solving, or provisioning. */
  signal?: AbortSignal;
  /** Optional callback invoked right before solving the PoW challenge. */
  onProgress?: (message: string) => void;
}

export interface TemporaryLoginResult {
  claimUrl: string;
  expiresAt: string;
  bouncerOrgId?: string;
  issuer: string;
  clientId: string;
  expiresIn: number;
}

interface WellKnownBouncerDocument {
  origin?: string;
  keys?: Array<{ alg?: string; public_key?: string }>;
}

/**
 * Derive a Bouncer private app's `client_id` from its `/.well-known/bouncer.json`:
 * `urn:bouncer:private:` + base64url(SHA-256("bouncer-private-app-v1" || 0x00 || origin || 0x00 || publicKey)).
 */
function derivePrivateAppClientId(origin: string, publicKeyBase64Url: string): string {
  const label = Buffer.from("bouncer-private-app-v1", "utf8");
  const originBytes = Buffer.from(origin, "utf8");
  const publicKeyBytes = Buffer.from(publicKeyBase64Url, "base64url");
  const zero = Buffer.from([0]);
  const digest = createHash("sha256")
    .update(Buffer.concat([label, zero, originBytes, zero, publicKeyBytes]))
    .digest("base64url");
  return `urn:bouncer:private:${digest}`;
}

/**
 * Discover Bouncer's issuer, client_id, and optional RFC 8707 resource from the Flamingo server.
 * Public apps serve RFC 9728 protected-resource metadata; private apps (e.g. local `flamingo dev`
 * or tailnet hosts) serve `/.well-known/bouncer.json` instead and omit `resource`.
 */
async function discoverTemporaryAuthTarget(
  mcpUrl: string,
  fetchImpl: typeof globalThis.fetch,
  issuerOverride?: string,
): Promise<{ issuer: string; clientId: string; origin: string; resource?: string }> {
  const parsed = new URL(mcpUrl);
  const origin = parsed.origin;
  const pathname = parsed.pathname.replace(/\/+$/, "");
  const candidates = [
    ...(pathname ? [`${origin}/.well-known/oauth-protected-resource${pathname}`] : []),
    `${origin}/.well-known/oauth-protected-resource`,
  ];

  for (const url of candidates) {
    const res = await fetchImpl(url, { headers: { Accept: "application/json" } });
    if (!res.ok) continue;
    const body = (await res.json().catch(() => null)) as ProtectedResourceMetadata | null;
    const issuer = body?.authorization_servers?.[0]?.trim();
    if (issuer) {
      return {
        issuer: issuer.replace(/\/+$/, ""),
        clientId: origin,
        origin,
        resource: body?.resource?.trim() || mcpUrl,
      };
    }
  }

  // Fallback for private apps (e.g. `http://127.0.0.1:8787`), which do not serve RFC 9728 metadata
  // and register themselves with Bouncer when `/.well-known/bouncer.json` is fetched.
  const bouncerDocRes = await fetchImpl(`${origin}/.well-known/bouncer.json`, {
    headers: { Accept: "application/json" },
  });
  if (bouncerDocRes.ok) {
    const doc = (await bouncerDocRes.json().catch(() => null)) as WellKnownBouncerDocument | null;
    const key = doc?.keys?.find((k) => k.alg === "ML-DSA-65" && typeof k.public_key === "string");
    if (doc?.origin === origin && key?.public_key) {
      const issuer = (issuerOverride?.trim() || DEFAULT_BOUNCER_ISSUER).replace(/\/+$/, "");
      return {
        issuer,
        clientId: derivePrivateAppClientId(origin, key.public_key),
        origin,
      };
    }
  }

  throw new FlamingoError(
    "UNAUTHENTICATED",
    `Could not discover an OAuth authorization server from ${origin} for temporary login.`,
    {
      hint: "Verify the --server URL points to a Flamingo deployment with Bouncer enabled (or run 'npx @semistrict/flamingo login').",
    },
  );
}

/**
 * Provision a temporary ("burner") workspace via Bouncer's Proof-of-Work endpoint without opening
 * a browser, store the OAuth 2.1 tokens + claim URL in the credential store, and return the claim
 * link for a human to take permanent ownership before expiration.
 */
export async function temporaryLogin(options: TemporaryLoginOptions): Promise<TemporaryLoginResult> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const { issuer, clientId, origin, resource } = await discoverTemporaryAuthTarget(
    options.mcpUrl,
    fetchImpl,
    options.issuer,
  );
  options.onProgress?.("Solving proof-of-work challenge...");

  let result;
  try {
    result = await createTemporaryAccount({
      issuer,
      clientId,
      ...(resource ? { resource } : {}),
      scope: "openid offline_access",
      workspaceName: options.workspaceName,
      agentName: options.agentName ?? "Flamingo CLI",
      returnUri: `${origin}/`,
      fetch: fetchImpl,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof BouncerError) {
      const hint =
        err.code === "temporary_accounts_disabled" ||
        err.code === "unsupported_grant_type" ||
        err.code === "unauthorized_client"
          ? "This Flamingo server does not allow temporary accounts (set temporaryAccounts: true in Bouncer policy). Run 'npx @semistrict/flamingo login' instead."
          : err.status === 429
            ? "Too many temporary account requests from this network. Wait a bit or run 'npx @semistrict/flamingo login'."
            : "Run 'npx @semistrict/flamingo login' to sign in via your browser instead.";
      throw new FlamingoError("UNAUTHENTICATED", `Temporary sign-in failed: ${err.message}`, {
        details: { bouncerCode: err.code, status: err.status },
        hint,
        cause: err,
      });
    }
    throw err;
  }

  const expiresAt = new Date(result.temporaryExpiresAt * 1000).toISOString();
  const temporary: TemporaryAccountMetadata = {
    claimUrl: result.claimUrl,
    expiresAt,
    ...(result.orgId ? { bouncerOrgId: result.orgId } : {}),
    issuer,
    clientId,
  };

  await options.store.update(options.mcpUrl, () => ({
    client: {
      client_id: clientId,
      redirect_uris: [],
    },
    tokens: {
      access_token: result.accessToken,
      token_type: result.tokenType,
      expires_in: result.expiresIn,
      scope: result.scope,
      ...(result.refreshToken ? { refresh_token: result.refreshToken } : {}),
    },
    temporary,
  }));

  return {
    claimUrl: result.claimUrl,
    expiresAt,
    ...(result.orgId ? { bouncerOrgId: result.orgId } : {}),
    issuer,
    clientId,
    expiresIn: result.expiresIn,
  };
}
