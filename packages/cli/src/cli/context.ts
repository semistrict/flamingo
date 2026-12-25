import { StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client";
import { CLI_VERSION_HEADER, FlamingoError, sitesMatching, THREAD_HEADER, type OrgOverview } from "@flamingo/protocol";
import { resolveAgentName } from "../agent-context.ts";
import { CredentialStore } from "../auth/credential-store.ts";
import { nativeTokenResolver, resolveCredential } from "../auth.ts";
import { resolveBearerToken } from "../auth/credentials.ts";
import { openBrowser } from "../auth/login.ts";
import type { CliContext, CliIo } from "../cli-command.ts";
import { inspectCommandDescriptor } from "../commands/discovery.ts";
import { cliHelpCommandFor } from "../commands/server-commands.ts";
import { threadContext } from "../commands/sessions.ts";
import { missingServerUrlError, parseServerUrl, type ResolvedCliConfig } from "../config.ts";
import { connectFlamingo, type FlamingoConnection } from "../connection.ts";
import type { WebSocketFactory } from "../watch.ts";
import pkg from "../../package.json" with { type: "json" };

/** Opens the transport to the server's MCP endpoint. */
export type TransportFactory = (target: {
  mcpUrl: string;
  token: string | undefined;
  store: CredentialStore;
  agentName?: string;
  thread?: string;
}) => Promise<Transport>;

export const httpTransport: TransportFactory = async (target) =>
  new StreamableHTTPClientTransport(new URL(target.mcpUrl), {
    authProvider: await resolveCredential(target),
    requestInit: { headers: {
      [CLI_VERSION_HEADER]: pkg.version,
      ...(target.agentName ? { "X-Flamingo-Agent-Name": target.agentName } : {}),
      ...(target.thread ? { [THREAD_HEADER]: target.thread } : {}),
    } },
  });

export interface RunCliOptions {
  io?: CliIo;
  /** How to reach the server (default: Streamable HTTP with the resolved credential). */
  transport?: TransportFactory;
  /** Public command metadata. Custom MCP transports use the bundled catalog unless supplied. */
  fetchCatalog?: typeof globalThis.fetch;
  /** Custom WebSocket factory for `flamingo watch` (defaults to globalThis.WebSocket). */
  webSocketFactory?: WebSocketFactory;
  /** Custom fetch implementation for asset/site transfers (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
  /** Optional abort signal for long-running commands (`watch`, `dev`). */
  signal?: AbortSignal;
}

export const processIo = (): CliIo => ({
  stdout: (m) => process.stdout.write(`${m}\n`),
  stderr: (m) => process.stderr.write(`${m}\n`),
  stdoutBytes: (b) => process.stdout.write(b),
  openUrl: openBrowser,
  get isTTY() {
    return Boolean(process.stdout.isTTY);
  },
  get isInteractive() {
    return Boolean(process.stdin.isTTY && process.stdout.isTTY);
  },
  env: process.env,
  cwd: process.cwd(),
});

export interface BuildCliContextOptions {
  io: CliIo;
  cwd: string;
  userConfigDir: string;
  resolvedConfig: ResolvedCliConfig;
  tokenFlag: string | undefined;
  agentFlag: string | undefined;
  quiet: boolean;
  transport: TransportFactory;
  fetchCatalog: typeof globalThis.fetch | undefined;
  webSocketFactory: WebSocketFactory | undefined;
  fetchFn: typeof globalThis.fetch | undefined;
  signal: AbortSignal | undefined;
}

export interface CliRuntime {
  ctx: CliContext;
  close(): Promise<void>;
  /** Whether the command has got as far as an answer from the server. */
  serverAnswered(): boolean;
}

export function buildCliContext(opts: BuildCliContextOptions): CliRuntime {
  const { io, cwd, userConfigDir, resolvedConfig, quiet, transport, fetchCatalog, webSocketFactory, fetchFn, signal } =
    opts;
  const rawServerUrl = resolvedConfig.server.value;
  let serverUrl: string | undefined = rawServerUrl;
  let mcpUrl: string | undefined;
  if (rawServerUrl) {
    try {
      serverUrl = parseServerUrl(rawServerUrl);
      mcpUrl = new URL("/mcp", serverUrl).toString();
    } catch {
      // Keep rawServerUrl so offline diagnostics (e.g. `flamingo doctor`) can inspect and report it.
      serverUrl = rawServerUrl;
      mcpUrl = undefined;
    }
  }
  const token = opts.tokenFlag ?? io.env.FLAMINGO_TOKEN;
  const agentName = resolveAgentName(opts.agentFlag, io.env);
  const profile = resolvedConfig.profile.value;
  const store = new CredentialStore(userConfigDir, profile);
  const commandIo: CliIo = quiet ? { ...io, stderr: () => {} } : io;

  const requireServerUrl = (): string => {
    if (!rawServerUrl) throw missingServerUrlError();
    return parseServerUrl(rawServerUrl);
  };
  const requireMcpUrl = (): string => new URL("/mcp", requireServerUrl()).toString();

  let connection: FlamingoConnection | undefined;
  let cachedOrgId = resolvedConfig.org.value;
  let cachedOverview: OrgOverview | undefined;
  const resolvedSites = new Map<string, string>();

  const connect = async () => {
    if (connection) return connection;
    const activeServerUrl = requireServerUrl();
    const activeMcpUrl = new URL("/mcp", activeServerUrl).toString();
    connection = await connectFlamingo(
      await transport({
        mcpUrl: activeMcpUrl,
        token,
        store,
        thread: threadContext(io.env),
        ...(agentName ? { agentName } : {}),
      }),
      {
        clientName: agentName,
        serverUrl: activeServerUrl,
        helpCommandFor: cliHelpCommandFor,
        ...(fetchCatalog
          ? {
              inspectCommand: (toolName: string) =>
                inspectCommandDescriptor({
                  server: activeServerUrl,
                  mcpUrl: activeMcpUrl,
                  toolName,
                  fetchCatalog,
                  resolveToken: () => resolveBearerToken({ mcpUrl: activeMcpUrl, token, store }).catch(() => undefined),
                  orgId: cachedOrgId,
                }),
            }
          : {}),
      },
    );
    return connection;
  };

  const fetchOverview = async (): Promise<OrgOverview> => {
    if (!cachedOverview) {
      cachedOverview = (await (await connect()).call("org_inspect", { section: "overview" })) as OrgOverview;
      if (!cachedOrgId && cachedOverview.orgId) cachedOrgId = cachedOverview.orgId;
    }
    return cachedOverview;
  };

  const resolveSiteId = async (raw?: string): Promise<string> => {
    const value = (raw ?? resolvedConfig.site.value)?.trim();
    if (!value) {
      throw new Error(
        "Missing site: pass --site <name-or-id>, set FLAMINGO_SITE_ID, run 'npx @semistrict/flamingo use --site <siteId>', or run inside a cloned site Git repo.",
      );
    }
    if (value.startsWith("site_")) return value;
    const cacheKey = value.toLowerCase();
    const cached = resolvedSites.get(cacheKey);
    if (cached) return cached;

    const overview = await fetchOverview();
    const matches = sitesMatching(overview.sites, value);
    if (matches.length === 1) {
      const match = matches[0]!;
      resolvedSites.set(cacheKey, match.id);
      commandIo.stderr(`Using site: ${match.name} (${match.id})`);
      return match.id;
    }
    if (matches.length > 1) {
      const list = matches.map((s) => `${s.name} (${s.id})`).join(", ");
      throw new FlamingoError(
        "INVALID_QUERY",
        `Site name '${value}' is ambiguous (${matches.length} matches): ${list}.`,
        {
          details: { query: value, matches: matches.map((s) => ({ id: s.id, name: s.name })) },
          hint: `Pass an explicit site ID with --site <id> (for example, --site ${matches[0]!.id}).`,
        },
      );
    }
    const available = overview.sites.map((s) => `${s.name} (${s.id})`).join(", ");
    throw new FlamingoError("NOT_FOUND", `No site named '${value}' found in this organization.`, {
      details: { query: value, availableSites: overview.sites.map((s) => ({ id: s.id, name: s.name })) },
      hint: available
        ? `Available sites: ${available}. Pass --site <name-or-id> or run 'npx @semistrict/flamingo org inspect'.`
        : "Run 'npx @semistrict/flamingo site create <name>' to create a site, or 'npx @semistrict/flamingo org inspect' to list sites.",
    });
  };

  const ctx: CliContext = {
    io: commandIo,
    cwd,
    configDir: userConfigDir,
    resolvedConfig,
    serverUrl,
    mcpUrl,
    requireServerUrl,
    requireMcpUrl,
    defaultSiteId: resolvedConfig.site.value,
    defaultOrgId: resolvedConfig.org.value,
    profile,
    quiet,
    token,
    store,
    connect,
    resolveToken: (resolveOpts) => nativeTokenResolver({ mcpUrl: requireMcpUrl(), token, store })(resolveOpts),
    resolveOrgId: async () => {
      if (cachedOrgId) return cachedOrgId;
      const overview = await fetchOverview();
      cachedOrgId = overview.orgId;
      return cachedOrgId;
    },
    resolveSiteId,
    webSocketFactory,
    fetch: fetchFn,
    signal,
  };

  return {
    ctx,
    close: async () => {
      await connection?.close();
    },
    serverAnswered: () => connection?.answered ?? false,
  };
}
