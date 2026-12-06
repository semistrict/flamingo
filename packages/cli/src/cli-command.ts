import type { CredentialStore } from "./auth/credential-store.ts";
import type { FlamingoConnection } from "./connection.ts";

export interface CliIo {
  stdout: (msg: string) => void;
  stderr: (msg: string) => void;
  env: Record<string, string | undefined>;
}

export interface CliOptionSpec {
  type: "string" | "boolean";
  description: string;
  /** Shown in help as `--name <valueName>`. */
  valueName?: string;
}

export interface CliPositional {
  name: string;
  optional?: boolean;
}

export interface CliArgs {
  positionals: string[];
  options: Record<string, string | boolean | undefined>;
}

/** What a running command can use. */
export interface CliContext {
  io: CliIo;
  /** The Flamingo server, e.g. `https://flamingo.example.com`. */
  serverUrl: string;
  /** Its MCP endpoint, which every server command goes through. */
  mcpUrl: string;
  /** `--db` / `FLAMINGO_DATABASE_ID`. */
  defaultDatabaseId: string | undefined;
  store: CredentialStore;
  /** The connection to the server (opened on first use). */
  connect(): Promise<FlamingoConnection>;
}

export interface CliCommand {
  /** The words that select it, e.g. `["records", "query"]`. */
  path: readonly string[];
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

/** `databaseId`, from the command line or `--db`. */
export function requireDatabaseId(ctx: CliContext): string {
  if (!ctx.defaultDatabaseId) {
    throw new Error("Missing database: pass --db <databaseId> or set FLAMINGO_DATABASE_ID.");
  }
  return ctx.defaultDatabaseId;
}
