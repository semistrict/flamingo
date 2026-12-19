import type { ParseArgsOptionsConfig } from "node:util";
import type { CliCommand, CliOptionSpec } from "../cli-command.ts";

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

export const str = (value: string | boolean | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

export const toParseArgs = (options: Readonly<Record<string, CliOptionSpec>>): ParseArgsOptionsConfig =>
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
export function normalizeCliArgv(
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

export function suggestOption(unknown: string, options: Readonly<Record<string, CliOptionSpec>>): string | undefined {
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

/** Prefer inserting a missing command word or flattening legacy `manage`/`inspect` invocations. */
export function suggestCommand(words: readonly string[], commands: readonly CliCommand[]): string | undefined {
  if (words.length === 0) return;

  // Map legacy `<group> manage <action>` / `<group> inspect <action>` directly to flattened commands.
  if (words.length >= 3 && (words[1] === "manage" || words[1] === "inspect")) {
    const flattened = [words[0]!.toLowerCase(), words[2]!.toLowerCase().replaceAll("_", "-")];
    const exact = commands.find(
      (c) => c.path.length === flattened.length && c.path.every((w, i) => w === flattened[i]),
    );
    if (exact) return exact.path.join(" ");
    const fuzzy = suggestCommand(flattened, commands);
    if (fuzzy) return fuzzy;
  }

  // Match up to 3 words when the first two words form a valid multi-word group (e.g. `browser tabs`, `view edit`).
  const hasThreeWordGroup =
    words.length >= 3 &&
    commands.some((c) => c.path.length >= 3 && c.path[0] === words[0] && c.path[1] === words[1]);
  const rawSlice = hasThreeWordGroup ? words.slice(0, 3) : words.slice(0, 2);
  // Unknown command flags can leave their values in parseArgs' positional list.
  const input = rawSlice.map((w) => w.toLowerCase().replaceAll("_", "-")).join(" ");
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
export function findCliCommand<T extends CliCommand>(words: readonly string[], commands: readonly T[]): T | undefined {
  let best: T | undefined;
  for (const command of commands) {
    const matches = command.path.every((word, i) => words[i] === word);
    if (matches && command.path.length > (best?.path.length ?? 0)) best = command;
  }
  return best;
}
