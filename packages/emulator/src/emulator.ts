import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { createClient, type FlamingoClient } from "@flamingo/client";
import { nodeSiteCompiler } from "@flamingo/code-compiler/node";
import { doNames, FlamingoError, type ProjectDevUserSpec } from "@flamingo/protocol";
import { WebSocketServer, type WebSocket as NodeWs } from "ws";
import { findChrome } from "./browser/find-chrome.ts";
import { localChrome } from "./browser/local-chrome.ts";
import { collectLocalConfigFiles } from "./project/config-files.ts";
import { watchLocalProjectConfig } from "./project/watch-config.ts";
import { LocalDiskR2Bucket } from "./runtime/disk-r2.ts";
import { installEmulatorGlobals } from "./runtime/globals.ts";
import { WORKER_RUNTIME, type EmulatorHooks, type EmulatorWorkerEnv } from "./runtime/load-worker.ts";
import { NodeDurableObjectNamespace } from "./runtime/sqlite-do.ts";
import {
  bridgeNodeWebSocketToLocal,
  handleNodeCapnwebRpc,
  type LocalWebSocket,
  type NodeUpgradeResponse,
} from "./runtime/websockets.ts";
import { handleEmulatorRequest, sitePathFor, subdomainSiteUrlFor } from "./routes.ts";
import { announceRunning } from "./running.ts";
import { CHANGES_PATH, SHELL_SCRIPT_URL, type ShellScriptParts } from "./shell-script.ts";
import { LocalSite, type SiteCompileEvent } from "./site/local-site.ts";
import { ChangeWatcher } from "./site/watch.ts";
import {
  createInitialPersistedState,
  loadPersistedState,
  resetDataDir,
  resolveDefaultDataDir,
  savePersistedState,
} from "./state.ts";
import { proxyUpstreamWebSocket, rejectUpgrade, serveUpstreamSandboxRequest } from "./upstream.ts";
import { BUILTIN_DEV_USERS, EmulatedUserStore, type EmulatedUserSummary } from "./users.ts";

/**
 * Local Flamingo Emulator — runs the exact Flamingo Worker API, all 4 SQLite Durable Objects,
 * Security Rules, LiveQuery WebSockets, Cap'n Web `/rpc`, `/mcp`, and the `/sites/*` sandbox
 * shell in-process on Node.js (`node:sqlite`), persisting data to a local directory.
 */

export interface StartEmulatorOptions {
  /**
   * Directory where local SQLite DOs, assets, and emulator state are persisted.
   * Defaults to `~/.flamingo/emulator/<project-slug>-<hash>/` when `projectDir` is given,
   * or `~/.flamingo/emulator/default/`.
   */
  dataDir?: string;
  /** Optional project directory used to derive a stable per-project default `dataDir` and load local config. */
  projectDir?: string;
  /**
   * Optional local directory of the site's files, served straight from disk (zero DB/Git upload on save).
   * With an `app.jsx` or `app.tsx` in it, and no `site.build` in `projectDir`, it is an app in built-in
   * React, compiled when a page is asked for.
   */
  siteDir?: string;
  /** Reload open pages whenever a file of `siteDir` is saved. */
  watchSite?: boolean;
  /** Told when the site's app stops compiling, why, and when it compiles again. */
  onSiteCompile?: (event: SiteCompileEvent) => void;
  /** Load `flamingo.rules`, `flamingo.jsonc`, and `apis/*.jsonc` from `projectDir` into `DatabaseDO` on startup. */
  loadProjectConfig?: boolean;
  /** Watch declarative config paths (`flamingo.rules`, `flamingo.jsonc`, `apis/`) and reload on change. */
  watchConfig?: boolean;
  /** Optional callback invoked when watched project config reloads or fails validation. */
  onConfigReload?: (event: { ok: true; files: string[] } | { ok: false; error: Error }) => void;
  /** Display name for the default local site (default: `"local-app"`). */
  siteName?: string;
  /** Bind hostname (default: `"127.0.0.1"`). */
  host?: string;
  /** Bind port (`0` selects an ephemeral free port; default: `8787`). */
  port?: number;
  /** Wipe `dataDir` before starting for a clean slate. */
  reset?: boolean;
  /**
   * Optional upstream frontend dev server URL (e.g. `"http://localhost:5173"`) to proxy
   * through `/sandbox/<token>/*` for local HMR while preserving Flamingo's sandbox shell.
   */
  upstream?: string;
  /** Additional or overridden emulated users beyond the built-in `owner`, `member`, `viewer` presets. */
  users?: readonly ProjectDevUserSpec[];
  /** When true, browser requests with no cookie/subdomain start signed out instead of defaulting to `owner`. */
  defaultSignedOut?: boolean;
  /** Whether pages carry the bar that switches between the emulated users (default: true). */
  userBar?: boolean;
  /**
   * The Chrome that `site_preview` renders in, started when first needed (default: the one installed
   * on this machine). With `null`, or where there is none, the emulator does not offer `site_preview`.
   */
  chromePath?: string | null;
  /** Override environment variables used when resolving the default home directory and finding Chrome. */
  env?: Record<string, string | undefined>;
}

export interface EmulatedUserHandle {
  readonly user: EmulatedUserSummary;
  /** Real Flamingo API key (`flg_<orgId>_...`) for `@flamingo/client`, `/rpc`, `/realtime`, `/v1/commands/*`. */
  readonly apiKey: string;
  /** Real Flamingo OAuth 2.1 access token (`flgo_<orgId>_...`) for `/mcp` and CLI commands. */
  readonly oauthToken: string;
  /** Canonical hosted site URL on the emulator origin (uses session cookie). */
  readonly siteUrl: string;
  /** Isolated multi-tab browser URL (`http://<handle>.localhost:<port>/sites/...`) with automatic persona auth. */
  readonly subdomainSiteUrl: string;
  /** URL that sets this user's browser session cookie and redirects to the site. */
  readonly switchUrl: string;
  /** Raw `Cookie` request header authenticating browser/HTTP calls as this user. */
  readonly cookieHeader: string;
  /** Create a `@flamingo/client` SDK instance acting as this user. */
  client(siteId?: string): FlamingoClient;
  /** Call any Flamingo `/mcp` tool directly as this user (using their real OAuth 2.1 token). */
  mcpCall<T = Record<string, unknown>>(tool: string, args?: Record<string, unknown>): Promise<T>;
}

export interface EmulatedAgentHandle {
  readonly agentId: string;
  readonly name: string;
  readonly kind: "coding" | "runtime";
  readonly accessToken: string;
  /** Create a `@flamingo/client` SDK instance acting as this registered agent. */
  client(siteId?: string): FlamingoClient;
}

export interface EmulatorHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly orgId: string;
  readonly siteId: string;
  readonly siteUrl: string;
  readonly gitUrl: string;
  readonly dashboardUrl: string;
  readonly upstream: string | undefined;
  /** What the project has that the emulator cannot run, and so left out (`bindings/*.ts`, schedules, triggers, webhooks). */
  readonly skippedConfig: readonly string[];
  /** List all emulated users currently provisioned in this emulator. */
  listUsers(): EmulatedUserSummary[];
  /** Provision or update an emulated user (supports custom orgRoles, siteRoles, and separate orgs). */
  createUser(spec: ProjectDevUserSpec): Promise<EmulatedUserHandle>;
  /** Register an emulated agent in OrgDO + MemberDO and mint its OAuth 2.1 access token. */
  createAgent(spec: { name: string; kind?: "coding" | "runtime"; scopes?: string[] }): Promise<EmulatedAgentHandle>;
  /** Update an emulated user's orgRoles and/or siteRoles live in MemberDO + DatabaseDO. */
  updateUserRoles(
    handle: string,
    patch: { orgRoles?: string[]; siteRoles?: string[]; name?: string; email?: string },
    siteId?: string,
  ): Promise<EmulatedUserHandle>;
  /** Delete a non-builtin emulated user. */
  deleteUser(handle: string): Promise<{ deleted: true; handle: string }>;
  /** Obtain tokens, URLs, SDK client, and MCP caller for an emulated user by handle (e.g. `"owner"`, `"member"`, `"viewer"`). */
  asUser(handle: string): EmulatedUserHandle;
  /** Reload `flamingo.rules`, `flamingo.jsonc`, and `apis/*` from `projectDir` into the emulator's `DatabaseDO`. */
  reloadProjectConfig(): Promise<{ files: string[] }>;
  /** Stop the HTTP/WebSocket server, config watchers, and close all SQLite Durable Objects cleanly. */
  close(): Promise<void>;
}

function incomingToWebRequest(req: IncomingMessage, origin: string): Request {
  const hostHeader = req.headers.host;
  const base = hostHeader ? `http://${hostHeader}` : origin;
  const fullUrl = new URL(req.url ?? "/", base);
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  const method = (req.method ?? "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";

  let body: ReadableStream<Uint8Array> | undefined;
  if (hasBody) {
    body = new ReadableStream<Uint8Array>({
      start(controller) {
        req.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
        req.on("end", () => controller.close());
        req.on("error", (err) => controller.error(err));
      },
    });
  }

  return new Request(fullUrl, {
    method,
    headers,
    ...(body ? { body, duplex: "half" as const } : {}),
  } as RequestInit);
}

async function writeWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  const setCookies =
    typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
  for (const [key, value] of webRes.headers.entries()) {
    if (key.toLowerCase() === "set-cookie") continue;
    res.setHeader(key, value);
  }
  if (setCookies.length > 0) {
    res.setHeader("Set-Cookie", setCookies);
  }
  res.statusCode = webRes.status;
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const ok = res.write(Buffer.from(value));
        if (!ok) {
          await new Promise<void>((resolve) => res.once("drain", resolve));
        }
      }
    }
  } finally {
    reader.releaseLock();
    res.end();
  }
}

async function callMcpTool<T>(baseUrl: string, token: string, tool: string, args: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
  });
  const raw = await res.text();
  if (!res.ok) {
    try {
      const body = JSON.parse(raw) as { error?: { code?: string; message?: string; details?: Record<string, unknown>; hint?: string } };
      if (body.error?.code) {
        throw new FlamingoError(body.error.code as never, body.error.message ?? `HTTP ${res.status}`, {
          details: body.error.details,
          hint: body.error.hint,
        });
      }
    } catch (err) {
      if (err instanceof FlamingoError) throw err;
    }
    throw new FlamingoError("INTERNAL_ERROR", `MCP request failed (${res.status}): ${raw.slice(0, 300)}`);
  }
  const dataLines = raw
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  const payload = JSON.parse(dataLines.length > 0 ? dataLines[dataLines.length - 1]! : raw) as {
    result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
    error?: { message: string };
  };
  if (payload.error) {
    throw new FlamingoError("INTERNAL_ERROR", `MCP JSON-RPC error calling '${tool}': ${payload.error.message}`);
  }
  const text = payload.result?.content?.[0]?.text ?? "{}";
  const body = (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as unknown;
  if (payload.result?.isError) {
    const envelope = (body as { error?: { code?: string; message?: string; details?: Record<string, unknown>; hint?: string } }).error;
    if (envelope?.code) {
      throw new FlamingoError(envelope.code as never, envelope.message ?? `Tool '${tool}' failed`, {
        details: envelope.details,
        hint: envelope.hint,
      });
    }
    throw new FlamingoError("INTERNAL_ERROR", `MCP tool '${tool}' failed: ${text}`);
  }
  return body as T;
}

/**
 * Start a local Flamingo emulator backed by `node:sqlite` and local disk assets.
 */
export async function startEmulator(options: StartEmulatorOptions = {}): Promise<EmulatorHandle> {
  installEmulatorGlobals();

  const dataDir =
    options.dataDir ??
    resolveDefaultDataDir({
      projectDir: options.projectDir,
      name: options.siteName,
      env: options.env,
    });

  if (options.reset) {
    resetDataDir(dataDir);
  }

  let state = loadPersistedState(dataDir);
  if (!state) {
    state = createInitialPersistedState(options.siteName ?? "local-app");
    savePersistedState(dataDir, state);
  }

  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 8787;
  const upstream = options.upstream?.trim() ? options.upstream.trim().replace(/\/+$/, "") : undefined;
  if (upstream) {
    const parsedUpstream = new URL(upstream);
    if (parsedUpstream.protocol !== "http:" && parsedUpstream.protocol !== "https:") {
      throw new FlamingoError("INVALID_QUERY", `Invalid upstream URL '${upstream}'. Expected http:// or https://.`);
    }
  }

  const r2Bucket = new LocalDiskR2Bucket(dataDir);
  const exportsMap: Record<string, unknown> = {};
  let baseBindings: Record<string, unknown> = {};

  const orgNs = new NodeDurableObjectNamespace("OrgDO", WORKER_RUNTIME.OrgDO, dataDir, () => baseBindings, exportsMap);
  const userNs = new NodeDurableObjectNamespace("UserDO", WORKER_RUNTIME.UserDO, dataDir, () => baseBindings, exportsMap);
  const memberNs = new NodeDurableObjectNamespace("MemberDO", WORKER_RUNTIME.MemberDO, dataDir, () => baseBindings, exportsMap);
  const databaseNs = new NodeDurableObjectNamespace(
    "DatabaseDO",
    WORKER_RUNTIME.DatabaseDO,
    dataDir,
    () => baseBindings,
    exportsMap,
  );

  exportsMap.OrgDO = orgNs;
  exportsMap.UserDO = userNs;
  exportsMap.MemberDO = memberNs;
  exportsMap.DatabaseDO = databaseNs;

  let actualPort = requestedPort;
  const getOrigin = () => `http://${host}:${actualPort}`;

  const localSiteDir = !upstream && options.siteDir?.trim() ? options.siteDir.trim() : undefined;

  const localSite = localSiteDir
    ? new LocalSite({
        siteDir: localSiteDir,
        projectDir: options.projectDir,
        siteName: options.siteName ?? state.defaultSiteName ?? "local-app",
        reloads: options.watchSite === true,
        onCompile: options.onSiteCompile,
      })
    : undefined;
  /** Shells that wait to hear of changes to the site's files. */
  const waitingShells = new Set<NodeWs>();
  const siteWatcher =
    localSite && options.watchSite
      ? new ChangeWatcher(
          () => localSite.watched(),
          async (revision) => {
            await localSite.compile();
            for (const shell of waitingShells) shell.send(revision);
          },
        )
      : undefined;
  const shellScript: ShellScriptParts = { userBar: options.userBar !== false, reload: siteWatcher !== undefined };

  let userStore!: EmulatedUserStore;
  const emulatorHooks: EmulatorHooks = {
    readSession: (request) => userStore.readBrowserSession(request),
    handleRequest: (request, url) =>
      handleEmulatorRequest(request, url, {
        users: userStore,
        getOrigin,
        getPort: () => actualPort,
        getDataDir: () => dataDir,
        getUpstream: () => upstream,
        shellScript,
      }),
    handleRpc: (request, mainTarget, rpcOptions) => handleNodeCapnwebRpc(request, mainTarget, rpcOptions),
    siteCompiler: nodeSiteCompiler(),
    ...(shellScript.userBar || shellScript.reload ? { shellBarScriptUrl: SHELL_SCRIPT_URL } : {}),
    ...(localSite
      ? {
          resolveLocalSitePage: ({ orgId: targetOrgId, siteId: targetSiteId, route, viewerIsOwner }) => {
            if (targetOrgId !== userStore.defaultOrg.orgId || targetSiteId !== userStore.defaultSiteId) {
              return Promise.resolve(null);
            }
            return localSite.resolvePage(route, viewerIsOwner);
          },
        }
      : {}),
    upstreamConfigured: Boolean(upstream),
    ...(upstream
      ? {
          serveUpstreamSandbox: (input) => serveUpstreamSandboxRequest(upstream, getOrigin(), input),
        }
      : {}),
  };

  const chromePath = options.chromePath === undefined ? findChrome(options.env) : options.chromePath;
  const chrome = chromePath ? localChrome(chromePath) : null;

  baseBindings = {
    ASSETS_BUCKET: r2Bucket,
    SESSION_SECRET: state.secrets.sessionSecret,
    SECRETS_KEY: state.secrets.secretsKey,
    PLATFORM_ADMIN_SECRET: state.secrets.platformAdminSecret,
    EMULATOR: emulatorHooks,
    ...(chrome ? { BROWSER_CDP: chrome } : {}),
  };

  const workerEnv: EmulatorWorkerEnv = WORKER_RUNTIME.withDurableObjects(baseBindings, exportsMap);
  userStore = new EmulatedUserStore(dataDir, state, workerEnv, options.defaultSignedOut === true);

  // Bootstrap primary org, built-in owner, default site, and remaining built-in + custom users.
  await userStore.ensureOrg(state.defaultOrgKey);
  const ownerSpec = options.users?.find((u) => u.handle.trim().toLowerCase() === "owner") ?? BUILTIN_DEV_USERS[0]!;
  await userStore.upsertUser(
    {
      ...ownerSpec,
      handle: "owner",
      orgRoles: ownerSpec.orgRoles?.includes("admin") ? ownerSpec.orgRoles : ["admin", ...(ownerSpec.orgRoles ?? ["member"])],
      siteRoles: ownerSpec.siteRoles?.includes("owner") ? ownerSpec.siteRoles : ["owner", ...(ownerSpec.siteRoles ?? [])],
      builtin: true,
    },
    { applySiteRoles: false },
  );

  const siteId = await userStore.ensureDefaultSite(options.siteName);
  const ownerRecord = userStore.getUser("owner")!;
  await userStore.syncUserSiteRoles(ownerRecord, siteId);

  const customByHandle = new Map<string, ProjectDevUserSpec>();
  for (const spec of options.users ?? []) {
    const h = spec.handle.trim().toLowerCase();
    if (h !== "owner") customByHandle.set(h, spec);
  }
  for (const preset of BUILTIN_DEV_USERS) {
    if (preset.handle === "owner") continue;
    const override = customByHandle.get(preset.handle);
    customByHandle.delete(preset.handle);
    await userStore.upsertUser({ ...(override ?? preset), builtin: true });
  }
  for (const extra of customByHandle.values()) {
    await userStore.upsertUser(extra);
  }

  const commitConfig = async (files: ReadonlyMap<string, string>): Promise<void> => {
    if (files.size === 0) return;
    const dbStub = workerEnv.DATABASE_DO.getByName(doNames.site(userStore.defaultOrg.orgId, siteId));
    await (
      dbStub.commitSiteFiles as (input: {
        ref?: string;
        files: ReadonlyMap<string, string>;
        message?: string;
        syncOrg?: boolean;
        isOrgAdmin?: boolean;
      }) => Promise<unknown>
    )({
      ref: "refs/heads/main",
      files,
      message: "Load local project config",
      syncOrg: true,
      isOrgAdmin: true,
    });
  };

  const reloadProjectConfig = async (): Promise<{ files: string[] }> => {
    if (!options.projectDir) return { files: [] };
    const { files } = await collectLocalConfigFiles(options.projectDir);
    await commitConfig(files);
    return { files: [...files.keys()].sort() };
  };

  let configWatcher: { close(): void } | null = null;
  let skippedConfig: readonly string[] = [];
  if (options.projectDir && options.loadProjectConfig) {
    const initialCollected = await collectLocalConfigFiles(options.projectDir);
    skippedConfig = initialCollected.skipped;
    await commitConfig(initialCollected.files);
    if (options.watchConfig) {
      configWatcher = watchLocalProjectConfig(
        options.projectDir,
        {
          rulesFilename: initialCollected.rulesFilename,
          apisDir: initialCollected.apisDir,
        },
        async () => {
          try {
            const res = await reloadProjectConfig();
            options.onConfigReload?.({ ok: true, files: res.files });
          } catch (err) {
            options.onConfigReload?.({
              ok: false,
              error: err instanceof Error ? err : new Error(String(err)),
            });
          }
        },
      );
    }
  }

  const executionCtx = {
    waitUntil(promise: Promise<unknown>) {
      void promise.catch(() => {});
    },
    passThroughOnException() {},
    props: {},
  };

  const wss = new WebSocketServer({ noServer: true });
  const activeSockets = new Set<NodeWs>();

  const server: Server = createServer(async (req, res) => {
    try {
      const webReq = incomingToWebRequest(req, getOrigin());
      const webRes = await WORKER_RUNTIME.handleWorkerApiRequest(webReq, workerEnv, executionCtx);
      if (!webRes) {
        res.statusCode = 404;
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("Not Found");
        return;
      }
      await writeWebResponse(res, webRes);
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            error: {
              code: "INTERNAL_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
          }),
        );
      } else {
        res.end();
      }
    }
  });

  server.on("upgrade", async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      const webReq = incomingToWebRequest(req, getOrigin());
      const url = new URL(webReq.url);

      if (url.pathname === CHANGES_PATH && siteWatcher) {
        wss.handleUpgrade(req, socket, head, (shell) => {
          activeSockets.add(shell);
          waitingShells.add(shell);
          shell.once("close", () => {
            activeSockets.delete(shell);
            waitingShells.delete(shell);
          });
          if (siteWatcher.revision !== null) shell.send(siteWatcher.revision);
        });
        return;
      }

      // Upstream HMR WebSockets (non-Flamingo paths when `--upstream` is configured).
      const isFlamingoWs =
        url.pathname === "/rpc" ||
        /^\/v1\/orgs\/[^/]+\/sites\/[^/]+\/realtime$/.test(url.pathname);

      if (!isFlamingoWs && upstream) {
        wss.handleUpgrade(req, socket, head, (nodeWs) => {
          activeSockets.add(nodeWs);
          nodeWs.once("close", () => activeSockets.delete(nodeWs));
          proxyUpstreamWebSocket(nodeWs, req, upstream);
        });
        return;
      }

      const webRes = await WORKER_RUNTIME.handleWorkerApiRequest(webReq, workerEnv, executionCtx);
      const upgradeRes = webRes as unknown as NodeUpgradeResponse | null;
      if (!upgradeRes || upgradeRes.status !== 101) {
        const status = webRes?.status ?? 404;
        rejectUpgrade(socket, status, "Upgrade Rejected");
        return;
      }

      wss.handleUpgrade(req, socket, head, (nodeWs) => {
        activeSockets.add(nodeWs);
        nodeWs.once("close", () => activeSockets.delete(nodeWs));
        if (upgradeRes.onUpgrade) {
          upgradeRes.onUpgrade(nodeWs);
        } else if (upgradeRes.webSocket) {
          bridgeNodeWebSocketToLocal(nodeWs, upgradeRes.webSocket as LocalWebSocket);
        } else {
          nodeWs.close(1011, "Missing WebSocket handler");
        }
      });
    } catch {
      rejectUpgrade(socket, 500, "Internal Server Error");
    }
  });

  // Before the first page is asked for, so that what does not compile is said at once.
  await localSite?.compile();
  await siteWatcher?.start();

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo;
  actualPort = address.port;
  const origin = getOrigin();
  const withdrawAnnouncement = announceRunning(dataDir, origin);
  const orgId = userStore.defaultOrg.orgId;
  const siteUrl = `${origin}${sitePathFor(orgId, siteId)}`;
  const gitUrl = `${origin}/v1/orgs/${encodeURIComponent(orgId)}/sites/${encodeURIComponent(siteId)}/git`;

  const makeUserHandle = (handle: string): EmulatedUserHandle => {
    const record = userStore.getUser(handle);
    if (!record) {
      throw new FlamingoError("NOT_FOUND", `Emulated user '${handle}' does not exist.`, {
        hint: `Available users: ${userStore.listUsers().map((u) => u.handle).join(", ")}.`,
      });
    }
    const summary = userStore.summarize(record);
    const sitePath = sitePathFor(orgId, siteId);
    return {
      user: summary,
      apiKey: record.apiKey,
      oauthToken: record.oauthToken,
      siteUrl,
      subdomainSiteUrl: subdomainSiteUrlFor(record.handle, actualPort, orgId, siteId),
      switchUrl: `${origin}/_emulator/switch?user=${encodeURIComponent(record.handle)}&return_to=${encodeURIComponent(sitePath)}`,
      cookieHeader: userStore.makeSessionCookieHeader(record.handle),
      client: (targetSiteId = siteId) =>
        createClient({
          url: origin,
          orgId,
          siteId: targetSiteId,
          getToken: () => record.apiKey,
          cache: false,
        }),
      mcpCall: <T = Record<string, unknown>>(tool: string, args: Record<string, unknown> = {}) =>
        callMcpTool<T>(origin, record.oauthToken, tool, args),
    };
  };

  let closed = false;
  return {
    url: origin,
    host,
    port: actualPort,
    dataDir,
    orgId,
    siteId,
    siteUrl,
    gitUrl,
    dashboardUrl: `${origin}/_emulator/`,
    upstream,
    skippedConfig,
    listUsers: () => userStore.listUsers().map((u) => userStore.summarize(u)),
    createUser: async (spec) => {
      const created = await userStore.upsertUser(spec);
      return makeUserHandle(created.handle);
    },
    createAgent: async ({ name, kind = "runtime", scopes = ["*"] }) => {
      const orgStub = orgNs.getByName(doNames.org(orgId)) as unknown as {
        registerAgent(input: { name: string; kind: "coding" | "runtime"; scopes: string[] }): Promise<{
          agentId: string;
          clientId: string;
          clientSecret: string;
        }>;
        exchangeAgentClientCredentials(input: {
          clientId: string;
          clientSecret: string;
          scope?: string;
        }): Promise<{ access_token: string }>;
      };
      const registered = await orgStub.registerAgent({ name, kind, scopes });
      const memberStub = memberNs.getByName(doNames.member(orgId, registered.agentId)) as unknown as {
        upsertMember(input: {
          orgId: string;
          principalId: string;
          principalType: "agent";
          roles: string[];
          siteGrants: string[];
        }): Promise<unknown>;
      };
      await memberStub.upsertMember({
        orgId,
        principalId: registered.agentId,
        principalType: "agent",
        roles: ["member"],
        siteGrants: ["*"],
      });
      const tokenRes = await orgStub.exchangeAgentClientCredentials({
        clientId: registered.clientId,
        clientSecret: registered.clientSecret,
        scope: scopes.join(" "),
      });
      return {
        agentId: registered.agentId,
        name,
        kind,
        accessToken: tokenRes.access_token,
        client: (targetSiteId = siteId) =>
          createClient({
            url: origin,
            orgId,
            siteId: targetSiteId,
            getToken: () => tokenRes.access_token,
            cache: false,
          }),
      };
    },
    updateUserRoles: async (handle, patch, targetSiteId) => {
      const updated = await userStore.updateUserRoles(handle, patch, targetSiteId);
      return makeUserHandle(updated.handle);
    },
    deleteUser: (handle) => userStore.deleteUser(handle),
    asUser: (handle) => makeUserHandle(handle),
    reloadProjectConfig,
    close: async () => {
      if (closed) return;
      closed = true;
      withdrawAnnouncement();
      await chrome?.close();
      configWatcher?.close();
      configWatcher = null;
      siteWatcher?.close();
      for (const ws of activeSockets) {
        try {
          ws.terminate();
        } catch {
          // Ignore
        }
      }
      activeSockets.clear();
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      databaseNs.closeAll();
      memberNs.closeAll();
      userNs.closeAll();
      orgNs.closeAll();
    },
  };
}
