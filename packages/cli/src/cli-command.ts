import type { CredentialStore } from "./auth/credential-store.ts";
import type { ResolvedCliConfig } from "./config.ts";
import type { FlamingoConnection } from "./connection.ts";
import type { WebSocketFactory } from "./watch.ts";

export interface CliIo {
  stdout: (msg: string) => void;
  stderr: (msg: string) => void;
  /** Optional raw binary stdout writer (defaults to `process.stdout.write`). */
  stdoutBytes?: (bytes: Uint8Array) => void;
  /** Optional raw stdin text for non-interactive stdin commands like `git-credential` (used in tests). */
  stdinText?: string;
  /** Optional browser URL opener for interactive flows like `flamingo login` (real CLI sets `openBrowser`; omitted in tests). */
  openUrl?: (url: string) => void;
  /** Whether stdout is an interactive TTY (enables ANSI JSON highlighting when `< 50 KB` and `NO_COLOR` is unset). */
  isTTY?: boolean;
  /** Whether stdin+stdout are interactive TTYs for confirmation prompts. */
  isInteractive?: boolean;
  /** Optional interactive yes/no confirmation hook (defaults to readline prompt on stderr/stdin). */
  confirm?: (prompt: string) => Promise<boolean>;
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
  /** Accept one or more (or zero or more when `optional`) trailing positional arguments. */
  variadic?: boolean;
}

export interface CliArgs {
  positionals: string[];
  options: Record<string, string | boolean | undefined>;
  /** Raw tokens passed after `--`, when `--` was present in argv. */
  afterDoubleDash?: string[];
}

export type CliCommandCategory =
  | "Setup & Context"
  | "Project Sync (flamingo.jsonc)"
  | "Local Emulator & Dev"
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
  /** The Flamingo server base URL, e.g. `https://flamingo.example.com`, if configured. */
  serverUrl: string | undefined;
  /** Its MCP endpoint, which every server command goes through, if configured. */
  mcpUrl: string | undefined;
  /** Return the validated server base URL, or throw a self-healing FlamingoError if missing/invalid. */
  requireServerUrl(): string;
  /** Return the MCP endpoint URL for the configured server, or throw if missing/invalid. */
  requireMcpUrl(): string;
  /** `--db` / `FLAMINGO_DATABASE_ID` / `.flamingo.json` / user config. */
  defaultDatabaseId: string | undefined;
  /** `--org` / `FLAMINGO_ORG_ID` / `.flamingo.json` / user config. */
  defaultOrgId: string | undefined;
  /** Active named auth profile (`--profile` / `FLAMINGO_PROFILE` / config; default `"default"`). */
  profile: string;
  /** True when `-q` / `--quiet` suppressed non-error stderr chatter. */
  quiet: boolean;
  /** Explicit bearer token (`--token` / `FLAMINGO_TOKEN`), if set. */
  token: string | undefined;
  store: CredentialStore;
  /** The MCP connection to the server (opened on first use). */
  connect(): Promise<FlamingoConnection>;
  /** Resolve a bearer token for native HTTP/WebSocket endpoints. */
  resolveToken(options?: { refresh?: boolean }): Promise<string>;
  /** Resolve the active organization ID (`--org` / config, else fetched once via `org_overview`). */
  resolveOrgId(): Promise<string>;
  /** Resolve a database name or ID (`db_*` passes through; names resolve via cached `org_inspect`). */
  resolveDatabaseId(db?: string): Promise<string>;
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
  /** True when the command genuinely honors the global `--dry-run` flag without mutating state. */
  supportsDryRun?: boolean;
  positionals?: readonly CliPositional[];
  options?: Readonly<Record<string, CliOptionSpec>>;
  /** Returns the exit code (default 0). */
  run(ctx: CliContext, args: CliArgs): Promise<number | void>;
}

const MAX_HIGHLIGHT_BYTES = 50 * 1024;
const JSON_TOKEN_RE =
  /("(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;

/** Syntax-highlight formatted JSON with ANSI colors without altering any characters or structure. */
export function highlightJson(json: string): string {
  return json.replace(
    JSON_TOKEN_RE,
    (match, strToken?: string, colon?: string, boolToken?: string, nullToken?: string, numToken?: string) => {
      if (strToken !== undefined) {
        return colon !== undefined ? `\x1b[36m${strToken}\x1b[0m${colon}` : `\x1b[32m${strToken}\x1b[0m`;
      }
      if (boolToken !== undefined) return `\x1b[35m${boolToken}\x1b[0m`;
      if (nullToken !== undefined) return `\x1b[2m${nullToken}\x1b[0m`;
      if (numToken !== undefined) return `\x1b[33m${numToken}\x1b[0m`;
      return match;
    },
  );
}

export function printJson(io: CliIo, value: unknown): void {
  const raw = JSON.stringify(value, null, 2);
  const noColor = Boolean(io.env.NO_COLOR && io.env.NO_COLOR.length > 0);
  if (io.isTTY === true && !noColor && Buffer.byteLength(raw, "utf8") < MAX_HIGHLIGHT_BYTES) {
    io.stdout(highlightJson(raw));
    return;
  }
  io.stdout(raw);
}

/** Resolve `databaseId` (ID or friendly name) from the command line, env, or config. */
export async function requireDatabaseId(ctx: CliContext): Promise<string> {
  return ctx.resolveDatabaseId();
}
