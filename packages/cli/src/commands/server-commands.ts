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
 * CLI subcommands derived from Flamingo MCP commands:
 * - Single-operation tools like `records_query` become `flamingo records query`.
 * - Section-dispatched tools (`org_inspect`, `database_inspect`, `connections_inspect`) keep an
 *   optional `[section]` positional while preserving their `--action` audit-log filter.
 * - Action-dispatched tools (`*_manage`, `rules_inspect`, `browser_tabs`, `view_edit`, and any
 *   discovered server tool with an `action` enum) expand directly into one flat CLI subcommand
 *   per action value, with zero `manage` subcommand and zero `--action` dispatch flag.
 *
 * Commands replaced by richer offline/native implementations in `workflows.ts` are excluded via
 * `OVERRIDDEN_COMMANDS` and `mergeCliCommands` so every CLI path stays unique.
 */

export type ServerCliCommand = CliCommand & {
  toolName: string;
  dispatchValues: string[];
  fixedAction?: string;
};

export const OVERRIDDEN_COMMANDS: ReadonlySet<string> = new Set<FlamingoCommandName>([
  "docs_get",
  "logs_read",
  "assets_write",
  "records_get",
  "inbox_read",
]);

/**
 * Curated `toolName:action` pairs already completely covered by a richer native workflow
 * under an idiomatic verb (still inspectable via `flamingo schema <toolName>`).
 * Maps each shadowed `toolName:action` to its canonical workflow CLI path.
 */
export const SHADOWED_ACTION_ALIASES: Readonly<Record<string, string>> = {
  "comments_manage:create": "comments post",
  "bindings_manage:remove": "bindings delete",
  "rules_inspect:get": "rules status",
  "rules_inspect:roles": "roles list",
  "rules_manage:set_roles": "roles set",
};

export const SHADOWED_ACTIONS: ReadonlySet<string> = new Set(Object.keys(SHADOWED_ACTION_ALIASES));

/** Curated concise summaries for expanded `toolName:action` subcommands. */
export const ACTION_SUMMARIES: Readonly<Record<string, string>> = {
  "org_manage:set_theme": "Set or reset the organization's default page theme",
  "teams_manage:create": "Create a new organization team",
  "teams_manage:update": "Update an organization team's name or description",
  "teams_manage:delete": "Delete an organization team",
  "teams_manage:add_member": "Add an organization member to a team",
  "teams_manage:remove_member": "Remove a member from an organization team",
  "teams_manage:set_member_role": "Update a team member's role (member or maintainer)",
  "inbox_manage:notify": "Post an unread notification to an inbox",
  "inbox_manage:mark_read": "Mark inbox events as read",
  "inbox_manage:archive": "Archive inbox events",
  "inbox_manage:star": "Star a database in your workspace",
  "inbox_manage:unstar": "Remove a database from your workspace stars",
  "inbox_manage:mute": "Mute notifications for a database",
  "inbox_manage:unmute": "Unmute notifications for a database",
  "database_manage:create": "Create a new isolated database",
  "database_manage:clone": "Clone an existing database",
  "database_manage:update": "Update database metadata, folder assignment, or template settings",
  "database_manage:delete": "Permanently delete a database",
  "database_manage:checkpoint": "Save a database restore checkpoint",
  "database_manage:rollback": "Restore a database to a previous checkpoint",
  "database_manage:folder_create": "Create a shared database folder",
  "database_manage:folder_rename": "Rename a shared database folder",
  "database_manage:folder_delete": "Delete a shared database folder (unfiles its databases)",
  "rules_inspect:plan": "Validate draft Security Rules and index settings without applying",
  "rules_inspect:test": "Simulate a Security Rules check for a method and path",
  "rules_inspect:audit": "Audit active Security Rules for errors and overly broad access",
  "rules_manage:apply": "Apply Security Rules and index settings to a database",
  "pages_manage:list": "List hosted pages in flamingo:pages",
  "pages_manage:get": "Fetch a single hosted page",
  "pages_manage:create": "Create a new hosted page in flamingo:pages",
  "pages_manage:update": "Update a hosted page's content, title, or slug",
  "pages_manage:delete": "Delete a hosted page from flamingo:pages",
  "comments_manage:list": "List comment threads in flamingo:comments",
  "comments_manage:get": "Fetch a single comment thread",
  "comments_manage:reply": "Reply to an existing comment thread",
  "comments_manage:resolve": "Mark a comment thread as resolved",
  "comments_manage:reopen": "Reopen a resolved comment thread",
  "comments_manage:delete": "Delete a comment thread or reply",
  "browser_tabs:list": "List open preview browser tabs",
  "browser_tabs:new": "Open a new preview browser tab",
  "browser_tabs:select": "Switch to a preview browser tab by index",
  "browser_tabs:close": "Close a preview browser tab",
  "apis_manage:list": "List installed outside APIs in flamingo:apis",
  "apis_manage:install": "Install or update an outside API declaration in flamingo:apis",
  "apis_manage:remove": "Uninstall an outside API from flamingo:apis",
  "apis_manage:request_secret": "Mint a one-time link for a database owner to enter a secret",
  "connections_manage:create": "Create an organization API connection",
  "connections_manage:rotate": "Rotate an API connection's stored credential",
  "connections_manage:maintainers": "Update the maintainer list for an API connection",
  "connections_manage:grant": "Approve a database's access request for an API connection",
  "connections_manage:revoke": "Revoke an active database grant on an API connection",
  "connections_manage:suspend": "Suspend traffic through an API connection",
  "connections_manage:resume": "Resume a suspended API connection",
  "connections_manage:delete": "Permanently delete a retired API connection",
  "connections_manage:test": "Run a safe read-only connectivity probe on an API connection",
  "connections_manage:disconnect": "Disconnect your personal OAuth account across all databases",
  "connections_manage:disconnect_here": "Disconnect your personal OAuth account for one database",
  "connections_manage:discover": "Discover OIDC/OAuth metadata for a custom API issuer",
  "bindings_manage:list": "List installed stored bindings in flamingo:bindings",
  "bindings_manage:get": "Fetch a stored binding's definition and source",
  "bindings_manage:install": "Install or replace a stored binding in flamingo:bindings",
  "view_edit:start": "Start a live text edit preview on a shared page element",
  "view_edit:set": "Replace the active shared edit draft with text",
  "view_edit:append": "Append text to the active shared edit draft",
  "view_edit:finish": "Finish and keep the live edit preview in the shared tab",
  "view_edit:cancel": "Cancel and discard the unfinished live edit preview",
  "sessions_manage:create": "Create a new agent session",
  "sessions_manage:get": "Inspect an agent session by ID",
  "sessions_manage:add_participant": "Add a human participant to an agent session",
  "sessions_manage:remove_participant": "Remove a human participant from an agent session",
  "sessions_manage:close": "Close an active agent session",
};

const fieldsSet = (...names: string[]): ReadonlySet<string> => new Set(names);

/**
 * Per-action field allowlist for every bundled action-dispatched MCP tool so each expanded
 * subcommand's `--help` and `schema` only expose fields that actually apply to that action.
 */
export const ACTION_ALLOWED_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  "org_manage:set_theme": fieldsSet("theme"),

  "teams_manage:create": fieldsSet("slug", "name", "description", "color", "external"),
  "teams_manage:update": fieldsSet("teamId", "slug", "name", "description", "color", "external"),
  "teams_manage:delete": fieldsSet("teamId"),
  "teams_manage:add_member": fieldsSet("teamId", "userId", "role"),
  "teams_manage:remove_member": fieldsSet("teamId", "userId"),
  "teams_manage:set_member_role": fieldsSet("teamId", "userId", "role"),

  "inbox_manage:notify": fieldsSet("title", "body", "databaseId", "href", "recipientUserId", "dedupeKey"),
  "inbox_manage:mark_read": fieldsSet("eventId", "upToSeq", "all", "unread", "databaseId", "kinds"),
  "inbox_manage:archive": fieldsSet("eventId", "archived", "allRead", "databaseId", "kinds"),
  "inbox_manage:star": fieldsSet("databaseId"),
  "inbox_manage:unstar": fieldsSet("databaseId"),
  "inbox_manage:mute": fieldsSet("databaseId"),
  "inbox_manage:unmute": fieldsSet("databaseId"),

  "database_manage:create": fieldsSet("name", "id", "template", "folderId"),
  "database_manage:clone": fieldsSet("databaseId", "name", "id", "folderId"),
  "database_manage:update": fieldsSet("databaseId", "databaseIds", "name", "slug", "folderId", "template"),
  "database_manage:delete": fieldsSet("databaseId", "confirmDatabaseId"),
  "database_manage:checkpoint": fieldsSet("databaseId", "label"),
  "database_manage:rollback": fieldsSet("databaseId", "checkpointId"),
  "database_manage:folder_create": fieldsSet("name"),
  "database_manage:folder_rename": fieldsSet("folderId", "name"),
  "database_manage:folder_delete": fieldsSet("folderId"),

  "rules_inspect:get": fieldsSet("databaseId"),
  "rules_inspect:plan": fieldsSet("databaseId", "bundle"),
  "rules_inspect:test": fieldsSet("databaseId", "method", "path", "rules", "auth", "resource", "requestData"),
  "rules_inspect:audit": fieldsSet("databaseId"),
  "rules_inspect:roles": fieldsSet("databaseId"),

  "rules_manage:apply": fieldsSet("databaseId", "bundle", "idempotencyKey"),
  "rules_manage:set_roles": fieldsSet("databaseId", "principalId", "roles"),

  "pages_manage:list": fieldsSet("databaseId"),
  "pages_manage:get": fieldsSet("databaseId", "id", "route", "slug"),
  "pages_manage:create": fieldsSet(
    "databaseId",
    "id",
    "title",
    "slug",
    "route",
    "body",
    "assetId",
    "contentType",
    "cacheControl",
    "spaFallback",
    "hideChrome",
    "theme",
    "ignoreHtmlErrors",
  ),
  "pages_manage:update": fieldsSet(
    "databaseId",
    "id",
    "targetRoute",
    "targetSlug",
    "title",
    "slug",
    "route",
    "body",
    "assetId",
    "contentType",
    "cacheControl",
    "spaFallback",
    "hideChrome",
    "theme",
    "ifVersion",
    "ignoreHtmlErrors",
  ),
  "pages_manage:delete": fieldsSet("databaseId", "id", "route", "slug"),

  "comments_manage:list": fieldsSet("databaseId", "route", "status", "mention", "limit"),
  "comments_manage:get": fieldsSet("databaseId", "threadId"),
  "comments_manage:create": fieldsSet("databaseId", "route", "body", "quote"),
  "comments_manage:reply": fieldsSet("databaseId", "threadId", "body"),
  "comments_manage:resolve": fieldsSet("databaseId", "threadId"),
  "comments_manage:reopen": fieldsSet("databaseId", "threadId"),
  "comments_manage:delete": fieldsSet("databaseId", "threadId", "replyId"),

  "browser_tabs:list": fieldsSet("sessionId"),
  "browser_tabs:new": fieldsSet("sessionId", "databaseId", "route", "html", "url", "asRoles", "asUser"),
  "browser_tabs:select": fieldsSet("sessionId", "index"),
  "browser_tabs:close": fieldsSet("sessionId", "index"),

  "apis_manage:list": fieldsSet("databaseId"),
  "apis_manage:install": fieldsSet("databaseId", "id", "api"),
  "apis_manage:remove": fieldsSet("databaseId", "id"),
  "apis_manage:request_secret": fieldsSet("databaseId", "path", "field", "label"),

  "connections_manage:create": fieldsSet("name", "registration", "secret", "preset", "authMode", "clientId"),
  "connections_manage:rotate": fieldsSet("name", "revision", "secret"),
  "connections_manage:maintainers": fieldsSet("name", "revision", "members"),
  "connections_manage:grant": fieldsSet("name", "revision", "databaseId", "api", "generation", "automated"),
  "connections_manage:revoke": fieldsSet("name", "revision", "grant"),
  "connections_manage:suspend": fieldsSet("name", "revision"),
  "connections_manage:resume": fieldsSet("name", "revision"),
  "connections_manage:delete": fieldsSet("name", "revision"),
  "connections_manage:test": fieldsSet("name", "revision"),
  "connections_manage:disconnect": fieldsSet("name"),
  "connections_manage:disconnect_here": fieldsSet("name", "databaseId", "api"),
  "connections_manage:discover": fieldsSet("issuer"),

  "bindings_manage:list": fieldsSet("databaseId"),
  "bindings_manage:get": fieldsSet("databaseId", "name"),
  "bindings_manage:install": fieldsSet("databaseId", "name", "binding"),
  "bindings_manage:remove": fieldsSet("databaseId", "name"),

  "view_edit:start": fieldsSet("databaseId", "name", "ref", "selector"),
  "view_edit:set": fieldsSet("databaseId", "name", "text", "stream"),
  "view_edit:append": fieldsSet("databaseId", "name", "text"),
  "view_edit:finish": fieldsSet("databaseId", "name"),
  "view_edit:cancel": fieldsSet("databaseId", "name"),

  "sessions_manage:create": fieldsSet("databaseId", "sessionId", "agentId", "participants", "metadata"),
  "sessions_manage:get": fieldsSet("databaseId", "sessionId"),
  "sessions_manage:add_participant": fieldsSet("databaseId", "sessionId", "participantId"),
  "sessions_manage:remove_participant": fieldsSet("databaseId", "sessionId", "participantId"),
  "sessions_manage:close": fieldsSet("databaseId", "sessionId"),
};

/** Return the allowed input field names for a bundled `toolName:action`, or `undefined` if unscoped. */
export function allowedFieldsForAction(toolName: string, action: string): ReadonlySet<string> | undefined {
  return ACTION_ALLOWED_FIELDS[`${toolName}:${action}`];
}

function formatActionSummary(command: Command, fixedAction: string): string {
  const curated = ACTION_SUMMARIES[`${command.name}:${fixedAction}`];
  if (curated) return curated;
  const label = fixedAction.replaceAll("_", " ").replace(/^[a-z]/, (c) => c.toUpperCase());
  return `${label} (${command.title})`;
}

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
  comments: "Hosted Sites (flamingo:pages)",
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
  sessions_manage: new Set(["close"]),
  browser_tabs: new Set(["close"]),
  view_edit: new Set(["cancel"]),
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

function expandedCommandPath(commandName: string, fixedAction?: string): readonly string[] {
  const basePath = commandPath(commandName);
  if (fixedAction === undefined) return basePath;
  const actionSlug = fixedAction.replaceAll("_", "-");
  if (basePath.length === 2 && (basePath[1] === "manage" || basePath[1] === "inspect")) {
    return [basePath[0], actionSlug];
  }
  return [...basePath, actionSlug];
}

function buildCliCommand(
  command: Command,
  rawFields: InputField[],
  fixedAction?: string,
  knownBundledFieldNames?: ReadonlySet<string>,
): ServerCliCommand {
  const hasScreenshotOutput = command.name === "pages_preview" || command.name === "browser_take_screenshot";
  const opensBrowser = command.name === "connections_connect" || command.name === "view_open";
  const allowedFields = fixedAction !== undefined ? allowedFieldsForAction(command.name, fixedAction) : undefined;
  // Keep flags that drive local output/browser behavior — bound `action` discriminators — and
  // sibling-action fields out of this subcommand's options. Newly discovered server fields absent
  // from the bundled schema still pass through for forward compatibility.
  const fields = rawFields.filter(({ field, option }) => {
    if (fixedAction !== undefined && field === "action") return false;
    if (allowedFields && !allowedFields.has(field)) {
      const isNewDiscoveredField =
        "inputSchema" in command && knownBundledFieldNames !== undefined && knownBundledFieldNames.size > 0 && !knownBundledFieldNames.has(field);
      if (!isNewDiscoveredField) return false;
    }
    if (option === OUT_OPTION) return !hasScreenshotOutput;
    if (option === "print") return !opensBrowser;
    if (option === "tree") return command.name !== "view_snapshot";
    return true;
  });
  const dispatchField = fixedAction !== undefined ? undefined : findDispatchField(fields);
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
    if (fixedAction === undefined || fixedAction === "create" || fixedAction === "rotate") {
      options["secret-stdin"] = {
        type: "boolean",
        description: "Read the write-only credential from piped stdin for create or rotate. Omit for a private setup link.",
      };
    }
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

  const path = expandedCommandPath(command.name, fixedAction);
  const positional = command.name === "records_watch" ? "collection" : command.name === "view_eval" ? "expression" : undefined;
  return {
    toolName: command.name,
    ...(fixedAction !== undefined ? { fixedAction } : {}),
    dispatchValues: (dispatchField?.schema.enum ?? [])
      .filter((value): value is string => typeof value === "string" && /^[a-z][a-z0-9_-]*$/.test(value))
      .map((value) => value.replaceAll("_", "-")),
    path,
    category: CATEGORY_BY_GROUP[path[0]!] ?? "Orgs, Databases & Sessions",
    summary: fixedAction !== undefined ? formatActionSummary(command, fixedAction) : command.title,
    supportsDryRun: true,
    description: [
      command.description,
      ...(command.name === "records_mutate"
        ? [`Example: --operations '[{"op":"create","collection":"tasks","data":{"title":"..."}}]'`]
        : []),
      fixedAction !== undefined
        ? `MCP tool: ${command.name} (action: ${fixedAction})`
        : `MCP tool: ${command.name}`,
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
      if (fixedAction !== undefined) {
        if (input.action !== undefined) {
          const normalized = typeof input.action === "string" ? input.action.replaceAll("-", "_") : input.action;
          if (normalized !== fixedAction) {
            const shadowedTarget =
              typeof normalized === "string" ? SHADOWED_ACTION_ALIASES[`${command.name}:${normalized}`] : undefined;
            const suggestedAction = typeof input.action === "string" ? input.action.replaceAll("_", "-") : undefined;
            const suggestedPath = shadowedTarget ?? (suggestedAction ? [...path.slice(0, -1), suggestedAction].join(" ") : undefined);
            throw new FlamingoError(
              "INVALID_QUERY",
              `'${path.join(" ")}' always executes action '${fixedAction}' and cannot be overridden with action '${String(input.action)}' in --input.`,
              {
                details: { command: path.join(" "), expectedAction: fixedAction, receivedAction: input.action },
                hint: suggestedPath
                  ? `Omit "action" from --input, or run 'npx @semistrict/flamingo ${suggestedPath}' instead.`
                  : `Omit "action" from --input; '${path.join(" ")}' binds action '${fixedAction}' automatically.`,
              },
            );
          }
        }
        input.action = fixedAction;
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

      const hasActionDispatch = fixedAction !== undefined || dispatchField?.field === "action";
      if (isDestructiveInvocation(command, input, hasActionDispatch)) {
        const label =
          fixedAction === undefined && hasActionDispatch && typeof input.action === "string"
            ? `${path.join(" ")} ${input.action.replaceAll("_", "-")}`
            : path.join(" ");
        const confirmed = await confirmDestructiveAction(ctx, label, {
          force: args.options.force === true,
          details: { toolName: command.name, ...(fixedAction !== undefined ? { action: fixedAction } : {}) },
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

function toCliCommands(
  command: Command,
  fields: InputField[],
  knownBundledFieldNames?: ReadonlySet<string>,
): ServerCliCommand[] {
  const dispatchField = findDispatchField(fields);
  if (dispatchField?.field === "action") {
    const actions = (dispatchField.schema.enum ?? []).filter(
      (value): value is string =>
        typeof value === "string" &&
        /^[a-z][a-z0-9_-]*$/.test(value) &&
        !SHADOWED_ACTIONS.has(`${command.name}:${value}`),
    );
    if (actions.length > 0) {
      return actions.map((action) => buildCliCommand(command, fields, action, knownBundledFieldNames));
    }
    if ((dispatchField.schema.enum ?? []).length > 0) {
      return [];
    }
  }
  return [buildCliCommand(command, fields, undefined, knownBundledFieldNames)];
}

/**
 * Check whether a candidate CLI path is already owned or shadowed by a native workflow command.
 * Both `mergeCliCommands` and `discoveredSubcommands` share this exact rule so runtime dispatch
 * (`findCliCommand` checking `WORKFLOW_COMMANDS` first) and help/discovery stay strictly consistent.
 */
function isReservedByWorkflow(path: readonly string[], workflows: readonly CliCommand[]): boolean {
  return workflows.some(
    (workflow) =>
      workflow.path.length <= path.length &&
      workflow.path.every((word, index) => word === path[index]),
  );
}

/**
 * Combine native workflow commands and server-derived commands, letting richer workflow
 * implementations win whenever a server command collides with a workflow path.
 */
export function mergeCliCommands<TWorkflow extends CliCommand, TServer extends CliCommand>(
  workflows: readonly TWorkflow[],
  serverCommands: readonly TServer[],
): Array<TWorkflow | TServer> {
  return [...workflows, ...serverCommands.filter((c) => !isReservedByWorkflow(c.path, workflows))];
}

const bundled = FLAMINGO_COMMANDS.filter((command) => !OVERRIDDEN_COMMANDS.has(command.name));
const bundledFields = new Map<string, InputField[]>(bundled.map((command) => [
  command.name,
  inputFields(z.toJSONSchema(command.input, { io: "input", unrepresentable: "any" }) as JsonSchema),
]));
const bundledFieldNames = new Map<string, ReadonlySet<string>>(
  [...bundledFields.entries()].map(([name, list]) => [name, new Set(list.map((f) => f.field))]),
);
export const SERVER_COMMANDS: readonly ServerCliCommand[] = bundled.flatMap((command) =>
  toCliCommands(command, bundledFields.get(command.name)!, bundledFieldNames.get(command.name)),
);

/** Resolve the user-facing CLI command path for an MCP tool call (used in validation hints). */
export function cliHelpCommandFor(toolName: string, input?: Record<string, unknown>): string {
  const action = typeof input?.action === "string" ? input.action : undefined;
  if (action !== undefined) {
    const shadowed = SHADOWED_ACTION_ALIASES[`${toolName}:${action}`];
    if (shadowed) return shadowed;
    const exact = SERVER_COMMANDS.find((c) => c.toolName === toolName && c.fixedAction === action);
    if (exact) return exact.path.join(" ");
  }
  const match = SERVER_COMMANDS.find((c) => c.toolName === toolName && c.fixedAction === undefined);
  if (match) return match.path.join(" ");
  if (toolName === "logs_read") return "logs";
  if (toolName === "docs_get") return "docs";
  if (toolName === "records_get") return "records get";
  if (toolName === "inbox_read") return input?.mode === "watch" ? "inbox watch" : "inbox list";
  if (toolName === "assets_write") return action === "edit" ? "assets edit" : "assets put";
  if (
    SERVER_COMMANDS.some((c) => c.toolName === toolName && c.fixedAction !== undefined) ||
    Object.keys(SHADOWED_ACTION_ALIASES).some((key) => key.startsWith(`${toolName}:`))
  ) {
    return `schema ${toolName}`;
  }
  const base = commandPath(toolName);
  if (base.length === 2 && (base[1] === "manage" || base[1] === "inspect")) {
    return `schema ${toolName}`;
  }
  return base.join(" ");
}

/** Reserve native workflows, global flags and local I/O switches for the installed CLI. */
export function discoveredSubcommands(
  catalog: DiscoveredCommand[],
  workflows: readonly CliCommand[],
  globalOptions: Readonly<Record<string, CliOptionSpec>>,
): ServerCliCommand[] {
  const reserved = new Set([...Object.keys(globalOptions), INPUT_OPTION, "secret-stdin"]);
  const commands = new Map<string, ServerCliCommand>();
  for (const command of catalog) {
    if (OVERRIDDEN_COMMANDS.has(command.name)) continue;
    const basePath = commandPath(command.name);
    if (basePath[0] === "help" || basePath[0] in Object.prototype) continue;
    const fields = inputFields(command.inputSchema, bundledFields.get(command.name) ?? []);
    if (fields.some(({ field, option }) => field in Object.prototype || reserved.has(option))) continue;
    for (const expanded of toCliCommands(command, fields, bundledFieldNames.get(command.name))) {
      if (expanded.path.some((seg) => seg in Object.prototype)) continue;
      if (isReservedByWorkflow(expanded.path, workflows)) continue;
      const pathKey = expanded.path.join(" ");
      if (commands.has(pathKey)) continue;
      commands.set(pathKey, expanded);
    }
  }
  return [...commands.values()];
}
