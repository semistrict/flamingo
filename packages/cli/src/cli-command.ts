import type { CredentialStore } from "./auth/credential-store.ts";
import type { ResolvedCliConfig } from "./config.ts";
import type { FlamingoConnection } from "./connection.ts";
import type { WebSocketFactory } from "./watch.ts";

export interface CliIo {
  stdout: (msg: string) => void;
  stderr: (msg: string) => void;
  /** Optional raw binary stdout writer (defaults to `process.stdout.write`). */
  stdoutBytes?: (bytes: Uint8Array) => void;
  /** Optional browser URL opener for interactive flows like `flamingo login` (real CLI sets `openBrowser`; omitted in tests). */
  openUrl?: (url: string) => void;
  env: Record<string, string | undefined>;
  cwd?: string;
}

export interface CliOptionSpec {
  type: "string" | "boolean";
  description: string;
  /** Single-character alias, e.g. `"r"` for `-r`. */
  short?: string;
  /** Shown in help as `--name <valueName>`. */
  valueName?: string;
  /** Omit from `--help` listings (used for camelCase compatibility aliases). */
  hidden?: boolean;
}

export interface CliPositional {
  name: string;
  optional?: boolean;
}

export interface CliArgs {
  positionals: string[];
  options: Record<string, string | boolean | undefined>;
}

export type CliCommandCategory =
  | "Setup & Context"
  | "Project Sync (flamingo.jsonc)"
  | "Docs & Agent Skills (Offline)"
  | "Hosted Sites (flamingo:pages)"
  | "Preview Browser"
  | "Realtime Watch"
  | "Logs & Errors"
  | "Assets"
  | "Records"
  | "Security Rules & Indexes"
  | "Outside APIs & Secrets"
  | "Code & Bindings"
  | "Orgs, Databases & Sessions";

/** What a running command can use. */
export interface CliContext {
  io: CliIo;
  cwd: string;
  configDir: string;
  resolvedConfig: ResolvedCliConfig;
  /** The Flamingo server, e.g. `https://flamingo.example.com`. */
  serverUrl: string;
  /** Its MCP endpoint, which every server command goes through. */
  mcpUrl: string;
  /** `--db` / `FLAMINGO_DATABASE_ID` / `.flamingo.json` / user config. */
  defaultDatabaseId: string | undefined;
  /** `--org` / `FLAMINGO_ORG_ID` / `.flamingo.json` / user config. */
  defaultOrgId: string | undefined;
  /** Explicit bearer token (`--token` / `FLAMINGO_TOKEN`), if set. */
  token: string | undefined;
  store: CredentialStore;
  /** The MCP connection to the server (opened on first use). */
  connect(): Promise<FlamingoConnection>;
  /** Resolve a bearer token for native HTTP/WebSocket endpoints. */
  resolveToken(options?: { refresh?: boolean }): Promise<string>;
  /** Resolve the active organization ID (`--org` / config, else fetched once via `org_overview`). */
  resolveOrgId(): Promise<string>;
  /** Custom WebSocket factory (for tests). */
  webSocketFactory?: WebSocketFactory;
  /** Custom fetch implementation (for tests). */
  fetch?: typeof globalThis.fetch;
  /** Optional abort signal (SIGINT/SIGTERM or test signal). */
  signal?: AbortSignal;
}

export interface CliCommand {
  /** The words that select it, e.g. `["records", "query"]`. */
  path: readonly string[];
  category?: CliCommandCategory;
  summary: string;
  description?: string;
  positionals?: readonly CliPositional[];
  options?: Readonly<Record<string, CliOptionSpec>>;
  /** Returns the exit code (default 0). */
  run(ctx: CliContext, args: CliArgs): Promise<number | void>;
}

export function printJson(io: CliIo, value: unknown): void {
  io.stdout(JSON.stringify(value, null, 2));
}

/** `databaseId`, from the command line, env, or config. */
export function requireDatabaseId(ctx: CliContext): string {
  if (!ctx.defaultDatabaseId) {
    throw new Error(
      "Missing database: pass --db <databaseId>, set FLAMINGO_DATABASE_ID, or run 'npx @semistrict/flamingo use --db <databaseId>'.",
    );
  }
  return ctx.defaultDatabaseId;
}
