import { FlamingoError } from "@flamingo/protocol";
import type { ServerCommandSpec } from "./types.ts";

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
  command: ServerCommandSpec,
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

export function validateDryRunInput(
  command: ServerCommandSpec,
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
