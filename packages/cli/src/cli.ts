import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client";
import { FlamingoError } from "@flamingo/protocol";
import { configDir, CredentialStore } from "./auth/credential-store.ts";
import { resolveCredential } from "./auth/credentials.ts";
import type { CliArgs, CliCommand, CliContext, CliIo, CliOptionSpec } from "./cli-command.ts";
import { SERVER_COMMANDS } from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";
import { connectFlamingo, type FlamingoConnection } from "./connection.ts";
import pkg from "../package.json" with { type: "json" };

export const DEFAULT_SERVER_URL = "http://127.0.0.1:8787";

export const GLOBAL_OPTIONS = {
  server: {
    type: "string",
    valueName: "url",
    description: `Flamingo server (FLAMINGO_URL; default ${DEFAULT_SERVER_URL})`,
  },
  token: {
    type: "string",
    valueName: "token",
    description: "OAuth access token (FLAMINGO_TOKEN); default: your 'flamingo login' sign-in",
  },
  db: { type: "string", valueName: "id", description: "Database for commands that take one (FLAMINGO_DATABASE_ID)" },
  help: { type: "boolean", description: "Show help" },
  version: { type: "boolean", description: "Show the CLI version" },
} as const satisfies Record<string, CliOptionSpec>;

export const CLI_COMMANDS: readonly CliCommand[] = [...WORKFLOW_COMMANDS, ...SERVER_COMMANDS];

/** Opens the transport to the server's MCP endpoint. */
export type TransportFactory = (target: { mcpUrl: string; token: string | undefined; store: CredentialStore }) => Promise<Transport>;

const httpTransport: TransportFactory = async (target) =>
  new StreamableHTTPClientTransport(new URL(target.mcpUrl), { authProvider: await resolveCredential(target) });

export interface RunCliOptions {
  io?: CliIo;
  /** How to reach the server (default: Streamable HTTP with the resolved credential). */
  transport?: TransportFactory;
}

const processIo = (): CliIo => ({
  stdout: (m) => process.stdout.write(`${m}\n`),
  stderr: (m) => process.stderr.write(`${m}\n`),
  env: process.env,
});

/* ----------------------------- Help ----------------------------- */

function usage(command: CliCommand): string {
  const positionals = (command.positionals ?? []).map((p) => (p.optional ? `[${p.name}]` : `<${p.name}>`));
  return ["flamingo", ...command.path, ...positionals].join(" ");
}

function optionRows(options: Readonly<Record<string, CliOptionSpec>>): string[] {
  const rows = Object.entries(options).map(([name, spec]) => [
    spec.type === "boolean" ? `--${name}` : `--${name} <${spec.valueName ?? "value"}>`,
    spec.description,
  ]);
  const width = Math.max(...rows.map(([flag]) => flag!.length));
  return rows.map(([flag, description]) => `  ${flag!.padEnd(width)}  ${description}`.trimEnd());
}

const commandUsage = (command: CliCommand) => usage(command).slice("flamingo ".length);

/** One row per command, aligned with every other command's row. */
function commandRows(commands: readonly CliCommand[]): string[] {
  const width = Math.max(...CLI_COMMANDS.map((c) => commandUsage(c).length));
  return commands.map((c) => `  ${commandUsage(c).padEnd(width)}  ${c.summary}`);
}

function overviewHelp(): string {
  return [
    `Flamingo CLI ${pkg.version}`,
    "",
    "Usage: flamingo <command> [options]",
    "",
    "Workflows:",
    ...commandRows(WORKFLOW_COMMANDS),
    "",
    "Server commands (each runs the MCP tool of the same name, e.g. records query = records_query):",
    ...commandRows(SERVER_COMMANDS),
    "",
    "Global options:",
    ...optionRows(GLOBAL_OPTIONS),
    "",
    "Run 'flamingo <command> --help' for a command's options.",
  ].join("\n");
}

function groupHelp(group: string, commands: readonly CliCommand[]): string {
  return [`Commands in 'flamingo ${group}':`, ...commandRows(commands), "", "Run 'flamingo <command> --help' for a command's options."].join("\n");
}

function commandHelp(command: CliCommand): string {
  return [
    `${usage(command)}${command.options ? " [options]" : ""}`,
    "",
    command.summary,
    ...(command.description ? ["", command.description] : []),
    ...(command.options ? ["", "Options:", ...optionRows(command.options)] : []),
    "",
    "Global options:",
    ...optionRows(GLOBAL_OPTIONS),
  ].join("\n");
}

/* ----------------------------- Running ----------------------------- */

const toParseArgs = (options: Readonly<Record<string, CliOptionSpec>>): ParseArgsOptionsConfig =>
  Object.fromEntries(Object.entries(options).map(([name, { type }]) => [name, { type }]));

/** The command whose path is the longest prefix of `words`. */
function findCliCommand(words: readonly string[]): CliCommand | undefined {
  let best: CliCommand | undefined;
  for (const command of CLI_COMMANDS) {
    const matches = command.path.every((word, i) => words[i] === word);
    if (matches && command.path.length > (best?.path.length ?? 0)) best = command;
  }
  return best;
}

function reportError(io: CliIo, err: unknown): void {
  if (err instanceof FlamingoError) {
    io.stderr(`${err.code}: ${err.message}`);
    if (err.hint) io.stderr(`Hint: ${err.hint}`);
  } else {
    io.stderr(err instanceof Error ? err.message : String(err));
  }
}

const str = (value: string | boolean | undefined): string | undefined => (typeof value === "string" ? value : undefined);

export async function runCli(argv: string[], { io = processIo(), transport = httpTransport }: RunCliOptions = {}): Promise<number> {
  let connection: FlamingoConnection | undefined;
  try {
    // Find the command from its words first: its options decide how the rest parses.
    const leading = parseArgs({ args: argv, options: toParseArgs(GLOBAL_OPTIONS), strict: false, allowPositionals: true });
    const words = leading.positionals;
    if (leading.values.version) {
      io.stdout(pkg.version);
      return 0;
    }
    const helpRequested = words[0] === "help";
    const target = helpRequested ? words.slice(1) : words;
    const command = findCliCommand(target);
    if (!command) {
      const group = CLI_COMMANDS.filter((c) => target.length > 0 && c.path[0] === target[0]);
      if (target.length === 1 && group.length > 0) {
        io.stdout(groupHelp(target[0]!, group));
        return 0;
      }
      if (target.length === 0) {
        io.stdout(overviewHelp());
        return 0;
      }
      io.stderr(`Unknown command: flamingo ${target.join(" ")}`);
      io.stderr("Run 'flamingo --help' for the list of commands.");
      return 1;
    }
    if (helpRequested || leading.values.help) {
      io.stdout(commandHelp(command));
      return 0;
    }

    const parsed = parseArgs({
      args: argv,
      options: toParseArgs({ ...GLOBAL_OPTIONS, ...command.options }),
      strict: true,
      allowPositionals: true,
    });
    // No option is `multiple`, so none parses to an array.
    const values = parsed.values as CliArgs["options"];
    const positionals = parsed.positionals;
    const args = positionals.slice(command.path.length);
    const expected = command.positionals ?? [];
    const required = expected.filter((p) => !p.optional).length;
    if (args.length < required || args.length > expected.length) {
      throw new Error(`Usage: ${usage(command)}`);
    }

    const serverUrl = str(values.server) ?? io.env.FLAMINGO_URL ?? DEFAULT_SERVER_URL;
    const mcpUrl = new URL("/mcp", serverUrl).toString();
    const token = str(values.token) ?? io.env.FLAMINGO_TOKEN;
    const store = new CredentialStore(configDir(io.env));
    const ctx: CliContext = {
      io,
      serverUrl,
      mcpUrl,
      defaultDatabaseId: str(values.db) ?? io.env.FLAMINGO_DATABASE_ID,
      store,
      connect: async () => (connection ??= await connectFlamingo(await transport({ mcpUrl, token, store }))),
    };
    return (await command.run(ctx, { positionals: args, options: values })) ?? 0;
  } catch (err) {
    reportError(io, err);
    return 1;
  } finally {
    await connection?.close();
  }
}
