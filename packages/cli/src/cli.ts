import { resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client";
import {
  THREAD_HEADER,
  FlamingoError,
  SITE_AUTHORING_HINT,
  toFlamingoError,
  type FlamingoErrorEnvelope,
  type OrgOverview,
} from "@flamingo/protocol";
import { resolveAgentName } from "./agent-context.ts";
import { configDir, CredentialStore } from "./auth/credential-store.ts";
import { nativeTokenResolver, resolveCredential } from "./auth.ts";
import { resolveBearerToken } from "./auth/credentials.ts";
import { openBrowser } from "./auth/login.ts";
import type {
  CliArgs,
  CliCommand,
  CliCommandCategory,
  CliContext,
  CliIo,
  CliOptionSpec,
} from "./cli-command.ts";
import { threadContext } from "./commands/sessions.ts";
import { discoverCommands, inspectCommandDescriptor } from "./commands/discovery.ts";
import { discoveredSubcommands, SERVER_COMMANDS } from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";
import { resolveCliConfig, type ResolvedCliConfig } from "./config.ts";
import { connectFlamingo, type FlamingoConnection } from "./connection.ts";
import type { WebSocketFactory } from "./watch.ts";
import pkg from "../package.json" with { type: "json" };

export const DEFAULT_SERVER_URL = "http://127.0.0.1:8787";

export const GLOBAL_OPTIONS = {
  server: {
    type: "string",
    valueName: "url",
    description: `Flamingo server (FLAMINGO_URL / config; default ${DEFAULT_SERVER_URL})`,
  },
  token: {
    type: "string",
    valueName: "token",
    description: "OAuth access token (FLAMINGO_TOKEN); default: your 'npx @semistrict/flamingo login' sign-in",
  },
  db: {
    type: "string",
    valueName: "name-or-id",
    description: "Database name or ID for commands that take one (FLAMINGO_DATABASE_ID / config)",
  },
  org: {
    type: "string",
    valueName: "id",
    description: "Organization ID for watch/site URLs (FLAMINGO_ORG_ID / config; auto-detected if omitted)",
  },
  profile: {
    type: "string",
    valueName: "name",
    description: "Named auth profile (FLAMINGO_PROFILE / config; default 'default')",
  },
  agent: {
    type: "string",
    valueName: "name",
    description: "Agent display name (FLAMINGO_AGENT_NAME; auto-detected in coding agents/CI)",
  },
  "dry-run": {
    type: "boolean",
    description: "Validate and preview inputs locally without contacting the server or writing changes",
  },
  force: {
    type: "boolean",
    description: "Bypass destructive-action confirmation prompts or overwrite existing state",
  },
  quiet: {
    type: "boolean",
    short: "q",
    description: "Suppress non-error status messages on stderr",
  },
  "json-errors": {
    type: "boolean",
    description:
      "Emit canonical JSON error envelopes ({ error: { code, message, retryable, details, hint } }) to stderr (FLAMINGO_JSON_ERRORS=1)",
  },
  help: { type: "boolean", short: "h", description: "Show help" },
  version: { type: "boolean", short: "v", description: "Show the CLI version" },
} as const satisfies Record<string, CliOptionSpec>;

export const CLI_COMMANDS: readonly CliCommand[] = [...WORKFLOW_COMMANDS, ...SERVER_COMMANDS];

const CATEGORY_ORDER: readonly CliCommandCategory[] = [
  "Setup & Context",
  "Project Sync (flamingo.jsonc)",
  "Docs & Agent Skills (Offline)",
  "Hosted Sites (flamingo:pages)",
  "Preview Browser",
  "Realtime Watch",
  "Logs & Errors",
  "Records",
  "Assets",
  "Security Rules & Indexes",
  "Outside APIs & Secrets",
  "Code & Bindings",
  "Orgs, Databases & Sessions",
];

/** Opens the transport to the server's MCP endpoint. */
export type TransportFactory = (target: {
  mcpUrl: string;
  token: string | undefined;
  store: CredentialStore;
  agentName?: string;
  thread?: string;
}) => Promise<Transport>;

const httpTransport: TransportFactory = async (target) =>
  new StreamableHTTPClientTransport(new URL(target.mcpUrl), {
    authProvider: await resolveCredential(target),
    requestInit: { headers: {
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
  /** Custom fetch implementation for asset/page transfers (defaults to globalThis.fetch). */
  fetch?: typeof globalThis.fetch;
  /** Optional abort signal for long-running commands (`watch`, `pages push --watch`). */
  signal?: AbortSignal;
}

const processIo = (): CliIo => ({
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

/* ----------------------------- Help ----------------------------- */

function commandUsage(command: CliCommand): string {
  const positionals = (command.positionals ?? []).map((p) => {
    const label = p.variadic ? `${p.name}...` : p.name;
    return p.optional ? `[${label}]` : `<${label}>`;
  });
  return [...command.path, ...positionals].join(" ");
}

function optionFlag(name: string, spec: CliOptionSpec): string {
  const long = spec.type === "boolean" ? `--${name}` : `--${name} <${spec.valueName ?? "value"}>`;
  return spec.short ? `-${spec.short}, ${long}` : long;
}

function optionRows(options: Readonly<Record<string, CliOptionSpec>>): string[] {
  const visible = Object.entries(options).filter(([, spec]) => !spec.hidden);
  if (visible.length === 0) return [];
  const rows = visible.map(([name, spec]) => [optionFlag(name, spec), spec.description]);
  const width = Math.max(...rows.map(([flag]) => flag!.length));
  return rows.map(([flag, description]) => `  ${flag!.padEnd(width)}  ${description}`.trimEnd());
}

const usage = (command: CliCommand) => `npx @semistrict/flamingo ${commandUsage(command)}`;

/** One row per command, aligned with every other command's row. */
function commandRows(commands: readonly CliCommand[], width = Math.max(...commands.map((c) => commandUsage(c).length))): string[] {
  return commands.map((c) => `  ${commandUsage(c).padEnd(width)}  ${c.summary}`);
}

function overviewHelp(commands: readonly CliCommand[]): string {
  const width = Math.max(...commands.map((c) => commandUsage(c).length));
  const sections: string[] = [
    `Flamingo CLI ${pkg.version}`,
    "",
    "Usage: npx @semistrict/flamingo <command> [options]",
    "",
    "Flamingo CLI: local file & site workflows, realtime LiveQuery watch,",
    "offline embedded docs & agent skills, and every Flamingo MCP tool.",
  ];

  const grouped = new Map<CliCommandCategory, CliCommand[]>();
  for (const cmd of commands) {
    const cat = cmd.category ?? "Orgs, Databases & Sessions";
    const list = grouped.get(cat) ?? [];
    list.push(cmd);
    grouped.set(cat, list);
  }

  for (const category of CATEGORY_ORDER) {
    const cmds = grouped.get(category);
    if (!cmds || cmds.length === 0) continue;
    sections.push("", `${category}:`);
    if (category === "Hosted Sites (flamingo:pages)") sections.push("  " + SITE_AUTHORING_HINT);
    sections.push(...commandRows(cmds, width));
  }

  sections.push(
    "",
    "Global options:",
    ...optionRows(GLOBAL_OPTIONS),
    "",
    "Agent & quickstart tips (offline docs included):",
    "  npx @semistrict/flamingo skill                                        Print full agent SKILL.md (offline)",
    "  npx @semistrict/flamingo docs                                         List all embedded guides (offline)",
    "  npx @semistrict/flamingo docs search <query>                          Search every guide (offline)",
    "  npx @semistrict/flamingo watch <col> --timeout 30s --once --collect   Long-poll for data or live changes",
    "  npx @semistrict/flamingo pages push <dir> --spa --prune               Publish a local site to flamingo:pages",
    "",
    "Run 'npx @semistrict/flamingo <command> --help' for a command's options.",
  );
  return sections.join("\n");
}

function groupHelp(group: string, commands: readonly CliCommand[]): string {
  return [
    `Commands in 'npx @semistrict/flamingo ${group}':`,
    ...(group === "pages" ? [SITE_AUTHORING_HINT, ""] : []),
    ...commandRows(commands),
    "",
    "Run 'npx @semistrict/flamingo <command> --help' for a command's options.",
  ].join("\n");
}

function commandHelp(command: CliCommand, commands: readonly CliCommand[]): string {
  const subcommands = commands.filter(
    (c) => c.path.length > command.path.length && command.path.every((w, i) => c.path[i] === w),
  );
  return [
    `${usage(command)}${command.options ? " [options]" : ""}`,
    "",
    command.summary,
    ...(command.description ? ["", command.description] : []),
    ...(subcommands.length > 0 ? ["", "Subcommands:", ...commandRows(subcommands)] : []),
    ...(command.options ? ["", "Options:", ...optionRows(command.options)] : []),
    "",
    "Global options:",
    ...optionRows(GLOBAL_OPTIONS),
    "",
    `Run 'npx @semistrict/flamingo schema ${command.path.join(" ")}' for exact input schema.`,
  ].join("\n");
}

/* ----------------------------- Running ----------------------------- */

const toParseArgs = (options: Readonly<Record<string, CliOptionSpec>>): ParseArgsOptionsConfig =>
  Object.fromEntries(
    Object.entries(options).map(([name, { type, short }]) => [name, { type, ...(short ? { short } : {}) }]),
  );

/** Convert camelCase flag names (e.g. `folderId`) to kebab-case (`folder-id`). */
function toKebabCase(name: string): string {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/**
 * Normalize CLI flags before `parseArgs`:
 * - map `--camelCase` to `--kebab-case` when the kebab-case option exists
 * - support `--bool-flag=true|false`, `--bool-flag true|false`, and `--no-bool-flag`
 */
function normalizeCliArgv(
  argv: readonly string[],
  options: Readonly<Record<string, CliOptionSpec>>,
): { args: string[]; boolOverrides: Record<string, boolean> } {
  const out: string[] = [];
  const boolOverrides: Record<string, boolean> = {};
  const resolveName = (raw: string): string => {
    if (raw in options) return raw;
    const kebab = toKebabCase(raw);
    if (kebab in options) return kebab;
    return raw;
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (!token.startsWith("--") || token.length <= 2) {
      out.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    const rawName = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    // Handle `--no-<boolFlag>` when `<boolFlag>` is a registered boolean option (and `no-...` isn't its own option).
    if (rawName.startsWith("no-") && !(rawName in options)) {
      const positive = resolveName(rawName.slice(3));
      if (options[positive]?.type === "boolean" && inlineVal === undefined) {
        boolOverrides[positive] = false;
        continue;
      }
    }

    const canonical = resolveName(rawName);
    const spec = options[canonical];
    if (spec?.type === "boolean") {
      if (inlineVal !== undefined) {
        const lower = inlineVal.toLowerCase();
        if (lower === "true" || lower === "false") {
          boolOverrides[canonical] = lower === "true";
          continue;
        }
        throw new Error(`--${canonical} is a boolean flag; expected 'true' or 'false', got '${inlineVal}'.`);
      }
      const next = argv[i + 1];
      if (next !== undefined && (next.toLowerCase() === "true" || next.toLowerCase() === "false")) {
        boolOverrides[canonical] = next.toLowerCase() === "true";
        i++;
        continue;
      }
      out.push(`--${canonical}`);
      continue;
    }

    if (spec) {
      out.push(inlineVal !== undefined ? `--${canonical}=${inlineVal}` : `--${canonical}`);
    } else {
      out.push(token);
    }
  }
  return { args: out, boolOverrides };
}

function suggestOption(unknown: string, options: Readonly<Record<string, CliOptionSpec>>): string | undefined {
  const clean = unknown.replace(/^--/, "");
  const kebab = toKebabCase(clean);
  const candidates = Object.entries(options)
    .filter(([, spec]) => !spec.hidden)
    .map(([name]) => name);
  if (candidates.includes(kebab)) return kebab;
  const lower = kebab.toLowerCase().replaceAll("-", "");
  for (const c of candidates) {
    if (c.toLowerCase().replaceAll("-", "") === lower) return c;
  }
  // Simple prefix / substring match for close typos
  for (const c of candidates) {
    if (c.startsWith(kebab) || kebab.startsWith(c)) return c;
  }
  return undefined;
}

function editDistance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (const a of left) {
    const next = [row[0]! + 1];
    for (let i = 0; i < right.length; i++) {
      next.push(Math.min(next[i]! + 1, row[i + 1]! + 1, row[i]! + Number(a !== right[i])));
    }
    row = next;
  }
  return row[right.length]!;
}

/** Prefer inserting a missing command word over replacing a valid action. */
function suggestCommand(words: readonly string[], commands: readonly CliCommand[]): string | undefined {
  // Unknown command flags can leave their values in parseArgs' positional list.
  const input = words.slice(0, 2).join(" ").toLowerCase();
  if (input.length > 128) return;
  let best: string | undefined;
  let score = Math.min(4, Math.ceil(input.length / 4));
  function consider(path: readonly string[]) {
    const candidate = path.join(" ");
    const missingVerb = path.length === 3 && path[0] === words[0] && path[2] === words[1];
    if (!missingVerb && Math.abs(input.length - candidate.length) > score) return;
    const distance = missingVerb ? 1 : editDistance(input, candidate);
    if (distance <= score) {
      best = candidate;
      score = distance - 1;
    }
  }
  for (const command of commands) {
    consider(command.path);
    if ("dispatchValues" in command && Array.isArray(command.dispatchValues)) {
      for (const value of command.dispatchValues) consider([...command.path, value]);
    }
  }
  return best;
}

/** The command whose path is the longest prefix of `words`. */
function findCliCommand(words: readonly string[], commands: readonly CliCommand[]): CliCommand | undefined {
  let best: CliCommand | undefined;
  for (const command of commands) {
    const matches = command.path.every((word, i) => words[i] === word);
    if (matches && command.path.length > (best?.path.length ?? 0)) best = command;
  }
  return best;
}

const MAX_DETAIL_ENTRIES = 8;
const MAX_DETAIL_VALUE_CHARS = 240;
const MAX_DIAGNOSTIC_ITEMS = 5;

function parseJsonErrorsEnv(env: Record<string, string | undefined>): boolean {
  const raw = env.FLAMINGO_JSON_ERRORS?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** Detect explicit `--json-errors` / `--no-json-errors` in argv so parse and unknown-command failures also emit JSON envelopes. */
function parseJsonErrorsFlag(argv: readonly string[]): boolean | undefined {
  let enabled: boolean | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (token === "--json-errors" || token === "--jsonErrors") {
      const next = argv[i + 1];
      if (next !== undefined && (next.toLowerCase() === "true" || next.toLowerCase() === "false")) {
        enabled = next.toLowerCase() === "true";
        i++;
      } else {
        enabled = true;
      }
      continue;
    }
    if (token === "--no-json-errors" || token === "--no-jsonErrors") {
      enabled = false;
      continue;
    }
    if (token.startsWith("--json-errors=") || token.startsWith("--jsonErrors=")) {
      const value = token.slice(token.indexOf("=") + 1).toLowerCase();
      if (value === "true" || value === "false") enabled = value === "true";
    }
  }
  return enabled;
}

function truncateText(text: string, maxChars = MAX_DETAIL_VALUE_CHARS): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function formatDiagnosticItem(item: unknown): string {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return String(item);
  const obj = item as Record<string, unknown>;
  const message = typeof obj.message === "string" ? obj.message : undefined;
  if (typeof obj.line === "number" && message) {
    const loc = typeof obj.column === "number" ? `line ${obj.line}:${obj.column}` : `line ${obj.line}`;
    return `${loc}: ${message}`;
  }
  if (obj.path !== undefined && message) {
    const path = Array.isArray(obj.path) ? obj.path.map(String).join(".") : String(obj.path);
    return path ? `${path}: ${message}` : message;
  }
  return truncateText(JSON.stringify(obj), 120);
}

function formatDetailValue(key: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return truncateText(String(value));
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    if (key === "diagnostics" || key === "issues" || key === "errors") {
      const shown = value.slice(0, MAX_DIAGNOSTIC_ITEMS).map(formatDiagnosticItem);
      const suffix = value.length > MAX_DIAGNOSTIC_ITEMS ? ` (+${value.length - MAX_DIAGNOSTIC_ITEMS} more)` : "";
      return truncateText(`${shown.join("; ")}${suffix}`);
    }
    if (value.every((v) => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean")) {
      return truncateText(value.map(String).join(", "));
    }
    return truncateText(JSON.stringify(value));
  }
  if (typeof value === "object") {
    if (Object.keys(value as Record<string, unknown>).length === 0) return undefined;
    return truncateText(JSON.stringify(value));
  }
  return truncateText(String(value));
}

/** Format actionable `FlamingoError.details` fields concisely for human terminal stderr output. */
export function formatErrorDetails(details: Record<string, unknown>): string[] {
  const entries = Object.entries(details);
  if (entries.length === 0) return [];
  const lines: string[] = [];
  for (const [key, value] of entries) {
    const formatted = formatDetailValue(key, value);
    if (formatted === undefined) continue;
    lines.push(`${key}: ${formatted}`);
  }
  if (lines.length <= MAX_DETAIL_ENTRIES) return lines;
  return [
    ...lines.slice(0, MAX_DETAIL_ENTRIES),
    `+${lines.length - MAX_DETAIL_ENTRIES} more fields (pass --json-errors for full details)`,
  ];
}

/** Convert any CLI error into the canonical `{ error: { code, message, retryable, details, hint } }` envelope. */
export function toCliErrorEnvelope(err: unknown): FlamingoErrorEnvelope {
  if (err instanceof FlamingoError) return err.toEnvelope();
  if (err instanceof Error) {
    const errCode = (err as NodeJS.ErrnoException).code;
    if (typeof errCode === "string" && errCode.startsWith("ERR_PARSE_ARGS_")) {
      return new FlamingoError("INVALID_QUERY", err.message, {
        details: { parseErrorCode: errCode },
        hint: "Run 'npx @semistrict/flamingo --help' for usage and valid options.",
      }).toEnvelope();
    }
    if (
      err.message.startsWith("Usage:") ||
      err.message.startsWith("Missing database:") ||
      err.message.startsWith("--")
    ) {
      return new FlamingoError("INVALID_QUERY", err.message, {
        hint: "Run 'npx @semistrict/flamingo --help' for usage and valid options.",
      }).toEnvelope();
    }
  }
  return toFlamingoError(err).toEnvelope();
}

function reportError(io: CliIo, err: unknown, jsonErrors = false): void {
  if (jsonErrors) {
    io.stderr(JSON.stringify(toCliErrorEnvelope(err)));
    return;
  }
  if (err instanceof FlamingoError) {
    io.stderr(`${err.code}: ${err.message}`);
    const detailLines = formatErrorDetails(err.details);
    if (detailLines.length > 0) {
      io.stderr("Details:");
      for (const line of detailLines) io.stderr(`  ${line}`);
    }
    if (err.retryable) io.stderr("Retryable: true");
    if (err.hint) io.stderr(`Hint: ${err.hint}`);
  } else {
    io.stderr(err instanceof Error ? err.message : String(err));
  }
}

const str = (value: string | boolean | undefined): string | undefined => (typeof value === "string" ? value : undefined);

export async function runCli(
  argv: string[],
  {
    io = processIo(),
    transport = httpTransport,
    fetchCatalog = transport === httpTransport ? globalThis.fetch : undefined,
    webSocketFactory,
    fetch: fetchFn,
    signal,
  }: RunCliOptions = {},
): Promise<number> {
  let connection: FlamingoConnection | undefined;
  let jsonErrors = parseJsonErrorsFlag(argv) ?? parseJsonErrorsEnv(io.env);
  try {
    // Find the command from its words first: its options decide how the rest parses.
    const leading = parseArgs({
      args: argv,
      options: toParseArgs(GLOBAL_OPTIONS),
      strict: false,
      allowPositionals: true,
    });
    const words = leading.positionals;
    if (leading.values.version) {
      io.stdout(pkg.version);
      return 0;
    }
    const helpRequested = words[0] === "help";
    const target = helpRequested ? words.slice(1) : words;
    const cwd = io.cwd ?? process.cwd();
    const userConfigDir = configDir(io.env);
    const resolveConfig = (values: CliArgs["options"], projectDir?: string) => resolveCliConfig({
      flags: {
        server: str(values.server),
        db: str(values.db),
        org: str(values.org),
        profile: str(values.profile),
      },
      env: io.env,
      cwd,
      projectDir,
      userConfigDir,
      defaultServerUrl: DEFAULT_SERVER_URL,
    });

    let commands = CLI_COMMANDS;
    let discoveredConfig: ResolvedCliConfig | undefined;
    const local = findCliCommand(target, WORKFLOW_COMMANDS);
    const knownBundledServer = SERVER_COMMANDS.find((c) => c.path.every((word, i) => word === target[i]));
    const isDryRunLeading = leading.values["dry-run"] === true;
    if (!local && !(isDryRunLeading && knownBundledServer) && fetchCatalog && io.env.FLAMINGO_DISCOVERY !== "0") {
      // Only put bundled names in URLs. Unknown words may include positional values.
      discoveredConfig = await resolveConfig(leading.values as CliArgs["options"]);
      const catalog = await discoverCommands(discoveredConfig.server.value, fetchCatalog, knownBundledServer?.toolName);
      if (catalog) {
        const remote = discoveredSubcommands(catalog, WORKFLOW_COMMANDS, GLOBAL_OPTIONS);
        if (remote.length) commands = [...WORKFLOW_COMMANDS, ...remote];
      }
    }
    const command = local ?? findCliCommand(target, commands);
    if (!command) {
      const group = commands.filter((c) => target.length > 0 && c.path[0] === target[0]);
      if (target.length === 1 && group.length > 0) {
        io.stdout(groupHelp(target[0]!, group));
        return 0;
      }
      if (target.length === 0) {
        io.stdout(overviewHelp(commands));
        return 0;
      }
      const unknownCmd = target.slice(0, 2).join(" ");
      const suggestion = suggestCommand(target, commands);
      const catalogUnavailable = Boolean(discoveredConfig && commands === CLI_COMMANDS);
      if (jsonErrors) {
        reportError(
          io,
          new FlamingoError("NOT_FOUND", `Unknown command: npx @semistrict/flamingo ${unknownCmd}`, {
            details: {
              command: unknownCmd,
              ...(suggestion ? { suggestion: `flamingo ${suggestion}` } : {}),
              ...(catalogUnavailable ? { catalogUnavailable: true } : {}),
            },
            hint: suggestion
              ? `Did you mean: flamingo ${suggestion}? Run 'npx @semistrict/flamingo --help' for the list of commands.`
              : "Run 'npx @semistrict/flamingo --help' for the list of commands.",
          }),
          true,
        );
        return 1;
      }
      io.stderr(`Unknown command: npx @semistrict/flamingo ${unknownCmd}`);
      if (suggestion) io.stderr(`Did you mean: flamingo ${suggestion}?`);
      if (catalogUnavailable) {
        io.stderr("Could not load the server command catalog. Check --server and your network connection.");
      }
      io.stderr("Run 'npx @semistrict/flamingo --help' for the list of commands.");
      return 1;
    }
    if (helpRequested || leading.values.help) {
      io.stdout(commandHelp(command, commands));
      return 0;
    }

    const allOptions: Record<string, CliOptionSpec> = { ...GLOBAL_OPTIONS, ...command.options };
    const normalized = normalizeCliArgv(argv, allOptions);
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({
        args: normalized.args,
        options: toParseArgs(allOptions),
        strict: true,
        allowPositionals: true,
      });
    } catch (err) {
      if (err instanceof Error && (err as NodeJS.ErrnoException).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
        const match = /Unknown option '([^']+)'/.exec(err.message);
        const suggestion = match ? suggestOption(match[1]!, allOptions) : undefined;
        if (suggestion) {
          const wrapped = new Error(`${err.message}. Did you mean --${suggestion}?`);
          (wrapped as NodeJS.ErrnoException).code = "ERR_PARSE_ARGS_UNKNOWN_OPTION";
          throw wrapped;
        }
      }
      throw err;
    }
    // No option is `multiple`, so none parses to an array.
    const values: CliArgs["options"] = {
      ...(parsed.values as CliArgs["options"]),
      ...normalized.boolOverrides,
    };
    if (typeof values["json-errors"] === "boolean") {
      jsonErrors = values["json-errors"];
    }
    if (values["dry-run"] === true && !command.supportsDryRun) {
      const commandName = command.path.join(" ");
      throw new FlamingoError("INVALID_QUERY", `'${commandName}' does not support --dry-run.`, {
        details: { command: commandName, flag: "dry-run" },
        hint: "Omit --dry-run to run this command, or use a command that supports dry-run previews (server commands, sync, pull, pages push, pages pull, rules push, records import, or org theme push).",
      });
    }
    const quiet = values.quiet === true;
    const ddIndex = argv.indexOf("--");
    const afterDoubleDash = ddIndex >= 0 ? argv.slice(ddIndex + 1) : undefined;
    const positionals = parsed.positionals;
    const args = positionals.slice(command.path.length);
    const expected = command.positionals ?? [];
    const required = expected.filter((p) => !p.optional).length;
    const hasVariadic = expected.some((p) => p.variadic);
    if (args.length < required || (!hasVariadic && args.length > expected.length)) {
      throw new Error(`Usage: ${usage(command)}`);
    }

    const dirPosIndex = expected.findIndex((p) => p.name === "dir");
    const projectDir = dirPosIndex >= 0 && args[dirPosIndex] ? resolve(cwd, args[dirPosIndex]!) : undefined;
    const resolvedConfig = discoveredConfig ?? await resolveConfig(values, projectDir);
    const serverUrl = resolvedConfig.server.value;
    const mcpUrl = new URL("/mcp", serverUrl).toString();
    const token = str(values.token) ?? io.env.FLAMINGO_TOKEN;
    const agentName = resolveAgentName(str(values.agent), io.env);
    const profile = resolvedConfig.profile.value;
    const store = new CredentialStore(userConfigDir, profile);
    const commandIo: CliIo = quiet ? { ...io, stderr: () => {} } : io;
    let cachedOrgId = resolvedConfig.org.value;
    let cachedOverview: OrgOverview | undefined;
    const resolvedDatabases = new Map<string, string>();

    const connect = async () =>
      (connection ??= await connectFlamingo(
        await transport({ mcpUrl, token, store, thread: threadContext(io.env), ...(agentName ? { agentName } : {}) }),
        {
          clientName: agentName,
          serverUrl,
          ...(fetchCatalog
            ? {
                inspectCommand: (toolName: string) =>
                  inspectCommandDescriptor({
                    server: serverUrl,
                    mcpUrl,
                    toolName,
                    fetchCatalog,
                    resolveToken: () => resolveBearerToken({ mcpUrl, token, store }).catch(() => undefined),
                    orgId: cachedOrgId,
                  }),
              }
            : {}),
        },
      ));

    const fetchOverview = async (): Promise<OrgOverview> => {
      if (!cachedOverview) {
        cachedOverview = (await (await connect()).call("org_inspect", { section: "overview" })) as OrgOverview;
        if (!cachedOrgId && cachedOverview.orgId) cachedOrgId = cachedOverview.orgId;
      }
      return cachedOverview;
    };

    const resolveDatabaseId = async (raw?: string): Promise<string> => {
      const value = (raw ?? resolvedConfig.db.value)?.trim();
      if (!value) {
        throw new Error(
          "Missing database: pass --db <name-or-id>, set FLAMINGO_DATABASE_ID, or run 'npx @semistrict/flamingo use --db <databaseId>'.",
        );
      }
      if (value.startsWith("db_")) return value;
      const cacheKey = value.toLowerCase();
      const cached = resolvedDatabases.get(cacheKey);
      if (cached) return cached;

      const overview = await fetchOverview();
      const matches = overview.databases.filter((d) => d.name.trim().toLowerCase() === cacheKey);
      if (matches.length === 1) {
        const match = matches[0]!;
        resolvedDatabases.set(cacheKey, match.id);
        commandIo.stderr(`Using database: ${match.name} (${match.id})`);
        return match.id;
      }
      if (matches.length > 1) {
        const list = matches.map((d) => `${d.name} (${d.id})`).join(", ");
        throw new FlamingoError(
          "INVALID_QUERY",
          `Database name '${value}' is ambiguous (${matches.length} matches): ${list}.`,
          {
            details: { query: value, matches: matches.map((d) => ({ id: d.id, name: d.name })) },
            hint: `Pass an explicit database ID with --db <id> (for example, --db ${matches[0]!.id}).`,
          },
        );
      }
      const available = overview.databases.map((d) => `${d.name} (${d.id})`).join(", ");
      throw new FlamingoError("NOT_FOUND", `No database named '${value}' found in this organization.`, {
        details: { query: value, availableDatabases: overview.databases.map((d) => ({ id: d.id, name: d.name })) },
        hint: available
          ? `Available databases: ${available}. Pass --db <name-or-id> or run 'npx @semistrict/flamingo org inspect'.`
          : "Run 'npx @semistrict/flamingo database manage create --name <name>' to create a database, or 'npx @semistrict/flamingo org inspect' to list databases.",
      });
    };

    const ctx: CliContext = {
      io: commandIo,
      cwd,
      configDir: userConfigDir,
      resolvedConfig,
      serverUrl,
      mcpUrl,
      defaultDatabaseId: resolvedConfig.db.value,
      defaultOrgId: resolvedConfig.org.value,
      profile,
      quiet,
      token,
      store,
      connect,
      resolveToken: nativeTokenResolver({ mcpUrl, token, store }),
      resolveOrgId: async () => {
        if (cachedOrgId) return cachedOrgId;
        const overview = await fetchOverview();
        cachedOrgId = overview.orgId;
        return cachedOrgId;
      },
      resolveDatabaseId,
      webSocketFactory,
      fetch: fetchFn,
      signal,
    };
    return (await command.run(ctx, { positionals: args, options: values, afterDoubleDash })) ?? 0;
  } catch (err) {
    reportError(io, err, jsonErrors);
    return 1;
  } finally {
    await connection?.close();
  }
}
