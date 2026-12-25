import {
  FlamingoError,
  toFlamingoError,
  type FlamingoErrorEnvelope,
} from "@flamingo/protocol";
import pkg from "../../package.json" with { type: "json" };
import type { CliIo } from "../cli-command.ts";

const MAX_DETAIL_ENTRIES = 8;
const MAX_DETAIL_VALUE_CHARS = 240;
const MAX_DIAGNOSTIC_ITEMS = 5;

export function parseJsonErrorsEnv(env: Record<string, string | undefined>): boolean {
  const raw = env.FLAMINGO_JSON_ERRORS?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** Detect explicit `--json-errors` / `--no-json-errors` in argv so parse and unknown-command failures also emit JSON envelopes. */
export function parseJsonErrorsFlag(argv: readonly string[]): boolean | undefined {
  let enabled: boolean | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (token === "--json-errors") {
      const next = argv[i + 1];
      if (next !== undefined && (next.toLowerCase() === "true" || next.toLowerCase() === "false")) {
        enabled = next.toLowerCase() === "true";
        i++;
      } else {
        enabled = true;
      }
      continue;
    }
    if (token === "--no-json-errors") {
      enabled = false;
      continue;
    }
    if (token.startsWith("--json-errors=")) {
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
      err.message.startsWith("Missing site:") ||
      err.message.startsWith("--")
    ) {
      return new FlamingoError("INVALID_QUERY", err.message, {
        hint: "Run 'npx @semistrict/flamingo --help' for usage and valid options.",
      }).toEnvelope();
    }
  }
  return toFlamingoError(err).toEnvelope();
}

/**
 * What went wrong while a command read the server's answer. Reading a field of something that is not
 * there is how a CLI of another version than the server first notices, so that is what to tell people.
 */
export function asUnreadableAnswer(err: unknown): unknown {
  // A request that failed is a TypeError too, with its cause or a code.
  const unreadable = err instanceof TypeError && err.cause === undefined && !("code" in err);
  if (!unreadable) return err;
  return new FlamingoError(
    "CLIENT_VERSION_MISMATCH",
    `Flamingo CLI ${pkg.version} could not read the server's answer: the two are most likely of different versions.`,
    { details: { cliVersion: pkg.version, reason: err.message }, cause: err },
  );
}

export function reportError(io: CliIo, err: unknown, jsonErrors = false): void {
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
