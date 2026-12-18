import { readFile, writeFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { z } from "zod";
import {
  FLAMINGO_COMMANDS,
  type CommandInput,
  type CommandOutput,
  type FlamingoCommandName,
  type FlamingoCommandSpec,
} from "@flamingo/commands";
import { FlamingoError } from "@flamingo/protocol";
import { confirmDestructiveAction } from "../agent-context.ts";
import type { DiscoveredCommand } from "./discovery.ts";
import { printJson, type CliCommand, type CliCommandCategory, type CliOptionSpec } from "../cli-command.ts";

/**
 * One CLI subcommand per Flamingo command (each MCP tool): `records_query` becomes
 * `flamingo records query`, its input fields become options, and running it calls the tool.
 *
 * Commands replaced by richer offline/native implementations in `workflows.ts` are excluded
 * here so every CLI path stays unique and free of duplicate siblings.
 */

export const OVERRIDDEN_COMMANDS: ReadonlySet<string> = new Set<FlamingoCommandName>([
  "docs_get",
  "logs_read",
  "assets_write",
  "records_get",
]);

const CATEGORY_BY_GROUP: Record<string, CliCommandCategory> = {
  project: "Project Sync (flamingo.jsonc)",
  records: "Records",
  poll: "Realtime Watch",
  rules: "Security Rules & Indexes",
  assets: "Assets",
  apis: "Outside APIs & Secrets",
  connections: "Outside APIs & Secrets",
  code: "Code & Bindings",
  bindings: "Code & Bindings",
  pages: "Hosted Sites (flamingo:pages)",
  extensions: "Hosted Sites (flamingo:pages)",
  docs: "Docs & Agent Skills (Offline)",
  logs: "Logs & Errors",
  browser: "Preview Browser",
};

interface JsonSchema {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  description?: string;
  default?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
}

/** How an option's text becomes an input value. */
type ValueKind = "string" | "number" | "boolean" | "json";

function valueKind(schema: JsonSchema): ValueKind {
  const variants = schema.anyOf ?? schema.oneOf ?? [schema];
  const types = new Set(
    variants.flatMap((v) => {
      if (v.type !== undefined) return [v.type].flat();
      const literals = v.enum ?? ("const" in v ? [v.const] : []);
      return literals.map((value) => (value === null ? "null" : typeof value));
    }),
  );
  types.delete("null");
  if (types.size !== 1) return "json";
  const [type] = types;
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  return "json";
}

/** `databaseId` → `database-id`. */
export function optionName(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/** `database_manage` → `["database", "manage"]`. */
export function commandPath(name: string): [string] | [string, string] {
  if (name === "records_watch") return ["poll"];
  const split = name.indexOf("_");
  return [name.slice(0, split), name.slice(split + 1).replaceAll("_", "-")];
}

/** The whole input, as JSON; its own options override its fields. */
export const INPUT_OPTION = "input";
/** Where `flamingo pages preview` writes the PNG screenshot, instead of dropping the binary bytes. */
const OUT_OPTION = "out";

/** A JSON option value: inline JSON, `@<file>`, or `-` for stdin. */
async function readJsonArgument(value: string, option: string): Promise<unknown> {
  const source =
    value === "-" ? await text(process.stdin) : value.startsWith("@") ? await readFile(value.slice(1), "utf8") : value;
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(`--${option} must be JSON (or @<file>, or - for stdin).`);
  }
}

interface InputField {
  field: string;
  option: string;
  kind: ValueKind;
  required: boolean;
  schema: JsonSchema;
  fileInput: boolean;
}

type Command = FlamingoCommandSpec | DiscoveredCommand;

function inputFields(schema: JsonSchema, bundled?: readonly InputField[]): InputField[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {}).map(([field, fieldSchema]) => ({
    field,
    option: optionName(field),
    kind: valueKind(fieldSchema),
    required: required.has(field),
    schema: fieldSchema,
    // A changed schema cannot turn a literal string argument into a local file read.
    fileInput: !bundled || bundled.some((f) => f.field === field && f.kind === "json"),
  }));
}

/**
 * Leading dispatch field (`section` before `action`, since `org_inspect`/`database_inspect` also
 * carry an audit-log `action` filter) accepted as an optional positional argument on the CLI.
 */
function findDispatchField(fields: readonly InputField[]): InputField | undefined {
  const byName = (name: string) =>
    fields.find((f) => f.field === name && Array.isArray(f.schema.enum) && f.schema.enum.length > 0);
  return byName("section") ?? byName("action");
}

function normalizeEnumPositional(raw: string, allowed: readonly unknown[]): string {
  if (allowed.includes(raw)) return raw;
  const underscored = raw.replaceAll("-", "_");
  if (allowed.includes(underscored)) return underscored;
  return raw;
}

function describeField({ kind, required, schema, field, fileInput }: InputField): string {
  const notes = [
    schema.description,
    schema.enum ? `one of ${schema.enum.join(", ")}` : undefined,
    kind === "json" ? (fileInput ? "JSON, @<file>, or - for stdin" : "inline JSON") : undefined,
    required ? "required" : undefined,
    schema.default !== undefined ? `default ${JSON.stringify(schema.default)}` : undefined,
    field === "databaseId" ? "default --db" : undefined,
  ];
  return notes.filter(Boolean).join("; ");
}

async function coerce(value: string | boolean, { kind, option, fileInput }: InputField): Promise<unknown> {
  if (typeof value === "boolean") return value;
  switch (kind) {
    case "string":
      return value;
    case "number": {
      const n = Number(value);
      if (value.trim() === "" || Number.isNaN(n)) throw new Error(`--${option} must be a number.`);
      return n;
    }
    case "boolean":
      return value === "true";
    case "json":
      if (!fileInput && (value === "-" || value.startsWith("@"))) {
        throw new Error(`Use inline JSON for --${option} or pass the whole input with --input @file or --input -.`);
      }
      return readJsonArgument(value, option);
  }
}

const SENSITIVE_KEY_RE = /secret|token|password|key|credential|authorization/i;
const REDACTED_VALUE_MAP_KEYS = new Set(["headers", "query", "defaultheaders"]);

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

function isRedactedValueMapKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll("_", "").replaceAll("-", "");
  return REDACTED_VALUE_MAP_KEYS.has(normalized);
}

function redactObjectValues(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj)) {
    out[key] = "<redacted>";
  }
  return out;
}

/**
 * Recursively scrub credential-like fields (`secret`, `token`, `password`, `key`, `credential`,
 * `authorization`, `$secret` leaves) and every value inside `headers`, `query`, and
 * `defaultHeaders` objects to `"<redacted>"`.
 */
export function redactSensitiveFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactSensitiveFields(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        out[key] = "<redacted>";
      } else if (isRedactedValueMapKey(key) && val !== null && typeof val === "object" && !Array.isArray(val)) {
        out[key] = redactObjectValues(val as Record<string, unknown>);
      } else {
        out[key] = redactSensitiveFields(val);
      }
    }
    return out;
  }
  return value;
}

const DESTRUCTIVE_ACTION_VERBS = new Set(["delete", "remove", "revoke", "rollback", "purge"]);

const DESTRUCTIVE_COMMAND_ACTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  connections_manage: new Set(["rotate", "suspend", "disconnect", "disconnect_here"]),
  rules_manage: new Set(["apply", "set_roles"]),
  sessions_manage: new Set(["close", "cancel"]),
};

function isDestructiveActionValue(commandName: string, value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase().replaceAll("-", "_");
  if (DESTRUCTIVE_ACTION_VERBS.has(normalized)) return true;
  if (normalized.split("_").some((part) => DESTRUCTIVE_ACTION_VERBS.has(part))) return true;
  return DESTRUCTIVE_COMMAND_ACTIONS[commandName]?.has(normalized) === true;
}

const DESTRUCTIVE_COMMAND_NAME_PARTS = new Set([
  "delete",
  "remove",
  "revoke",
  "purge",
  "close",
  "stop",
  "clear",
  "reset",
]);

function hasDestructiveCommandName(commandName: string): boolean {
  const normalized = commandName.trim().toLowerCase().replaceAll("-", "_");
  return normalized.split("_").some((part) => DESTRUCTIVE_COMMAND_NAME_PARTS.has(part));
}

/**
 * Determine whether a concrete server-command invocation is destructive and must be gated by
 * `--force` (non-interactive) or an interactive confirmation prompt.
 */
export function isDestructiveInvocation(
  command: Command,
  input: Record<string, unknown>,
  hasActionDispatch: boolean,
): boolean {
  if (hasActionDispatch) {
    return isDestructiveActionValue(command.name, input.action);
  }
  if (command.name === "records_mutate") {
    const ops = input.operations;
    return (
      Array.isArray(ops) &&
      ops.some((op) => op !== null && typeof op === "object" && (op as { op?: unknown }).op === "delete")
    );
  }
  if (isDestructiveActionValue(command.name, input.action)) return true;
  return hasDestructiveCommandName(command.name);
}

function validateDryRunInput(
  command: Command,
  input: Record<string, unknown>,
  path: readonly string[],
): Record<string, unknown> {
  if ("input" in command) {
    const parsed = command.input.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
      throw new FlamingoError("INVALID_QUERY", `Invalid input for ${command.name}: ${issues.join("; ")}`, {
        details: {
          command: command.name,
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
        },
        hint: `Fix the fields in details.issues and retry. Run 'npx @semistrict/flamingo schema ${path.join(" ")}' for exact input schema.`,
      });
    }
    return parsed.data as Record<string, unknown>;
  }
  const missing = (command.inputSchema.required ?? []).filter((field) => input[field] === undefined);
  if (missing.length > 0) {
    throw new FlamingoError("INVALID_QUERY", `Invalid input for ${command.name}: missing required field(s): ${missing.join(", ")}`, {
      details: {
        command: command.name,
        issues: missing.map((field) => ({ path: [field], message: "Required" })),
      },
      hint: `Provide the missing field(s) and retry.`,
    });
  }
  return { ...input };
}

/** Commands whose output decides the exit code, so scripts and CI can act on it. */
const EXIT_CODES: { [TName in FlamingoCommandName]?: (output: CommandOutput<TName>, input: Record<string, unknown>) => number } = {
  rules_inspect: (report, input) =>
    input.action === "audit" &&
    report !== null &&
    typeof report === "object" &&
    (report as { state?: unknown }).state === "fail"
      ? 1
      : 0,
};

function toCliCommand(command: Command, fields: InputField[]): CliCommand & { toolName: string; dispatchValues: string[] } {
  const hasScreenshotOutput = command.name === "pages_preview" || command.name === "browser_take_screenshot";
  const opensBrowser = command.name === "connections_connect" || command.name === "view_open";
  // Keep flags that drive local output and browser behavior out of tool arguments.
  fields = fields.filter(({ option }) => {
    if (option === OUT_OPTION) return !hasScreenshotOutput;
    if (option === "print") return !opensBrowser;
    if (option === "tree") return command.name !== "view_snapshot";
    return true;
  });
  const dispatchField = findDispatchField(fields);
  const options: Record<string, CliOptionSpec> = {};
  for (const f of fields) {
    const spec: CliOptionSpec = {
      type: f.kind === "boolean" ? "boolean" : "string",
      description: describeField(f),
      valueName: f.kind === "json" ? "json" : f.kind,
    };
    options[f.option] = spec;
    if (f.field !== f.option) {
      options[f.field] = { ...spec, hidden: true };
    }
  }
  if (command.name === "connections_manage") {
    delete options.secret;
    options["secret-stdin"] = { type: "boolean", description: "Read the write-only credential from piped stdin for create or rotate. Omit for a private setup link." };
  }
  if (opensBrowser) {
    options.print = { type: "boolean", description: "Print the link without opening the default browser" };
  }
  if (command.name === "view_snapshot") {
    options.tree = { type: "boolean", description: "Print just the accessibility tree with element references" };
  }
  const hasHtmlFileArg =
    command.name === "pages_preview" || command.name === "browser_navigate" || command.name === "browser_tabs";
  if (hasScreenshotOutput) {
    options[OUT_OPTION] = {
      type: "string",
      valueName: "path",
      description: "Write the rendered screenshot image to this file path",
    };
  }
  options[INPUT_OPTION] = {
    type: "string",
    valueName: "json",
    description: "The whole input as JSON (@<file>, or - for stdin); options override its fields",
  };

  const path = commandPath(command.name);
  const positional = command.name === "records_watch" ? "collection" : command.name === "view_eval" ? "expression" : undefined;
  return {
    toolName: command.name,
    dispatchValues: (dispatchField?.schema.enum ?? [])
      .filter((value): value is string => typeof value === "string" && /^[a-z][a-z0-9_-]*$/.test(value))
      .map(value => value.replaceAll("_", "-")),
    path,
    category: CATEGORY_BY_GROUP[path[0]] ?? "Orgs, Databases & Sessions",
    summary: command.title,
    supportsDryRun: true,
    description: [
      command.description,
      ...(command.name === "records_mutate"
        ? [`Example: --operations '[{"op":"create","collection":"tasks","data":{"title":"..."}}]'`]
        : []),
      `MCP tool: ${command.name}`,
    ].join("\n\n"),
    ...(positional ? { positionals: [{ name: positional, optional: true }] } : {}),
    ...(dispatchField ? { positionals: [{ name: dispatchField.field, optional: true }] } : {}),
    options,
    async run(ctx, args) {
      const raw = args.options[INPUT_OPTION];
      const input: Record<string, unknown> = Object.create(null);
      if (command.name === "connections_manage" && args.options["secret-stdin"] &&
          (raw === "-" || args.options.registration === "-")) {
        throw new Error("Choose a single input for stdin. Pass the registration as JSON or @file.");
      }
      if (typeof raw === "string") {
        const base = await readJsonArgument(raw, INPUT_OPTION);
        if (base === null || typeof base !== "object" || Array.isArray(base)) {
          throw new Error(`--${INPUT_OPTION} must be a JSON object.`);
        }
        if (command.name === "connections_manage" && "secret" in base && raw !== "-" && !raw.startsWith("@")) {
          throw new Error("Use --secret-stdin, --input @file or a private setup link for credentials.");
        }
        Object.assign(input, base);
      }
      if (positional && args.positionals[0] !== undefined) {
        input[positional] = args.positionals[0];
      }
      if (dispatchField && args.positionals[0] !== undefined) {
        input[dispatchField.field] = normalizeEnumPositional(
          args.positionals[0],
          dispatchField.schema.enum ?? [],
        );
      }
      for (const f of fields) {
        const value = args.options[f.option] ?? args.options[f.field];
        if (value !== undefined) {
          if (hasHtmlFileArg && f.field === "html" && typeof value === "string") {
            input[f.field] =
              value === "-"
                ? await text(process.stdin)
                : value.startsWith("@")
                  ? await readFile(value.slice(1), "utf8")
                  : value;
          } else {
            const coerced = await coerce(value, f);
            input[f.field] =
              dispatchField && f.field === dispatchField.field && typeof coerced === "string"
                ? normalizeEnumPositional(coerced, dispatchField.schema.enum ?? [])
                : coerced;
          }
        }
      }
      if (command.name === "connections_manage" && args.options["secret-stdin"]) {
        if (process.stdin.isTTY || input.secret !== undefined || raw === "-" || !["create", "rotate"].includes(String(input.action))) {
          throw new Error("Pipe a single credential to --secret-stdin for create or rotate, without --input - or another secret.");
        }
        input.secret = (await text(process.stdin)).trim();
      }
      const skipDefaultDatabaseId =
        (command.name === "connections_manage" && !["grant", "disconnect_here"].includes(String(input.action))) ||
        ((command.name === "browser_navigate" || command.name === "browser_tabs") &&
          typeof input.url === "string" &&
          /\/sites\/[^/]+\/[^/]+/.test(input.url)) ||
        (command.name === "browser_tabs" && input.action !== "new");
      if (
        !skipDefaultDatabaseId &&
        fields.some((f) => f.field === "databaseId") &&
        input.databaseId === undefined &&
        ctx.defaultDatabaseId
      ) {
        input.databaseId = ctx.defaultDatabaseId;
      }

      if (args.options["dry-run"] === true) {
        const validated = validateDryRunInput(command, input, path);
        printJson(ctx.io, {
          command: path.join(" "),
          toolName: command.name,
          dryRun: true,
          validated: true,
          input: redactSensitiveFields(validated),
        });
        return 0;
      }

      const hasActionDispatch = dispatchField?.field === "action";
      if (isDestructiveInvocation(command, input, hasActionDispatch)) {
        const label =
          hasActionDispatch && typeof input.action === "string"
            ? `${path.join(" ")} ${input.action.replaceAll("_", "-")}`
            : path.join(" ");
        const confirmed = await confirmDestructiveAction(ctx, label, {
          force: args.options.force === true,
          details: { toolName: command.name },
          supportsDryRun: true,
        });
        if (!confirmed) return 1;
      }

      if (
        fields.some((f) => f.field === "databaseId") &&
        typeof input.databaseId === "string" &&
        !input.databaseId.startsWith("db_")
      ) {
        input.databaseId = await ctx.resolveDatabaseId(input.databaseId);
      }

      const connection = await ctx.connect();
      const output = "inputSchema" in command
        ? await connection.callDiscovered(command, input)
        : await connection.call(command.name, input as CommandInput<typeof command.name>);
      if (command.name === "connections_connect" && !args.options.print) {
        const url = new URL((output as CommandOutput<"connections_connect">).url);
        if (url.origin !== new URL(ctx.serverUrl).origin || !/^https?:$/.test(url.protocol) ||
            !/^\/v1\/orgs\/[^/]+\/connections$/.test(url.pathname) || !url.searchParams.has("connect")) {
          throw new Error("The server returned an invalid account connection URL.");
        }
        ctx.io.openUrl?.(url.href);
      }
      if (command.name === "view_open" && !args.options.print) {
        const url = new URL((output as CommandOutput<"view_open">).url);
        if (url.origin !== new URL(ctx.serverUrl).origin || !/^https?:$/.test(url.protocol) || !url.pathname.startsWith("/sites/")) {
          throw new Error("The server returned an invalid view URL.");
        }
        ctx.io.openUrl?.(url.href);
      }
      if (command.name === "view_snapshot" && args.options.tree) {
        const { snapshot } = output as CommandOutput<"view_snapshot">;
        if (!snapshot) throw new Error("Open a fresh view link to inspect this page.");
        ctx.io.stdout(snapshot.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ""));
      } else if (hasScreenshotOutput) {
        const preview = output as { screenshotBase64: string; [key: string]: unknown };
        const { screenshotBase64, ...meta } = preview;
        const bytes = Buffer.from(screenshotBase64, "base64");
        const outPath = args.options[OUT_OPTION];
        if (typeof outPath === "string") {
          await writeFile(outPath, bytes);
          printJson(ctx.io, { ...meta, screenshotBytes: bytes.byteLength, savedTo: outPath });
        } else {
          printJson(ctx.io, { ...meta, screenshotBytes: bytes.byteLength });
        }
      } else {
        printJson(ctx.io, output);
      }
      const exitCode = EXIT_CODES[command.name as FlamingoCommandName] as
        | ((output: unknown, input: Record<string, unknown>) => number)
        | undefined;
      return exitCode?.(output, input) ?? 0;
    },
  };
}

const bundled = FLAMINGO_COMMANDS.filter((command) => !OVERRIDDEN_COMMANDS.has(command.name));
const bundledFields = new Map<string, InputField[]>(bundled.map((command) => [
  command.name,
  inputFields(z.toJSONSchema(command.input, { io: "input", unrepresentable: "any" }) as JsonSchema),
]));
export const SERVER_COMMANDS = bundled.map((command) => toCliCommand(command, bundledFields.get(command.name)!));

/** Reserve native workflows, global flags and local I/O switches for the installed CLI. */
export function discoveredSubcommands(
  catalog: DiscoveredCommand[],
  workflows: readonly CliCommand[],
  globalOptions: Readonly<Record<string, CliOptionSpec>>,
): CliCommand[] {
  const reserved = new Set([...Object.keys(globalOptions), INPUT_OPTION, "secret-stdin"]);
  const commands = new Map<string, CliCommand>();
  for (const command of catalog) {
    if (OVERRIDDEN_COMMANDS.has(command.name)) continue;
    const path = commandPath(command.name);
    if (path[0] === "help" || path[0] in Object.prototype || workflows.some((c) => c.path.every((word, i) => word === path[i]))) continue;
    const fields = inputFields(command.inputSchema, bundledFields.get(command.name) ?? []);
    if (fields.some(({ field, option }) => field in Object.prototype || reserved.has(option))) continue;
    commands.set(command.name, toCliCommand(command, fields));
  }
  return [...commands.values()];
}
