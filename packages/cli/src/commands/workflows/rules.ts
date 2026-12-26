import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseRules } from "@flamingo/core";
import { FlamingoError, RulesTestInputSchema, type RuleMethod } from "@flamingo/protocol";
import { printJson, requireSiteId, type CliCommand, type CliContext } from "../../cli-command.ts";
import { readRulesFile } from "../../rules.ts";

const CATEGORY = "Security Rules & Indexes" as const;

function parseRuleMethod(raw: string | undefined): RuleMethod {
  const validMethods = RulesTestInputSchema.shape.method.options;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const parsed = RulesTestInputSchema.shape.method.safeParse(trimmed);
  if (!parsed.success) {
    throw new FlamingoError("INVALID_QUERY", `Invalid rule test <method> '${raw ?? ""}'.`, {
      details: { field: "method", value: raw, validMethods: [...validMethods] },
      hint: `Choose one of: ${validMethods.join(", ")}.`,
    });
  }
  return parsed.data;
}

function parseTestPath(raw: string | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a non-empty document <path>.", {
      details: { field: "path", value: raw },
      hint: "Pass a database-relative path such as 'tasks/t_1' or 'users/usr_1/notes/n1', or for list a collection such as 'tasks'.",
    });
  }
  return trimmed;
}

async function readDraftRulesOption(ctx: CliContext, raw: string | boolean | undefined): Promise<string | undefined> {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new FlamingoError("INVALID_QUERY", "--rules must be a non-empty file path.", {
      details: { field: "rules", value: raw },
      hint: "Pass a local Security Rules file path such as '--rules flamingo.rules'.",
    });
  }
  const filePath = raw.trim();
  const resolvedPath = resolve(ctx.cwd, filePath);
  try {
    return await readRulesFile(resolvedPath);
  } catch (err) {
    if (err instanceof FlamingoError) throw err;
    const code = (err as NodeJS.ErrnoException)?.code;
    const message =
      code === "ENOENT"
        ? `Rules file not found: ${filePath}`
        : code === "EISDIR"
          ? `Expected a rules file path, but '${filePath}' is a directory.`
          : `Could not read --rules file '${filePath}': ${err instanceof Error ? err.message : String(err)}`;
    throw new FlamingoError("INVALID_QUERY", message, {
      details: { field: "rules", file: filePath, ...(code ? { errno: code } : {}) },
      hint: "Check that --rules points to a readable Security Rules file.",
    });
  }
}

async function readJsonOption(
  ctx: CliContext,
  raw: string | boolean | undefined,
  flag: string,
  field: string,
  opts: { allowNull?: boolean } = {},
): Promise<Record<string, unknown> | null | undefined> {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim()) {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be a JSON object, @<file>, or - for stdin.`, {
      details: { field, flag },
      hint: `Pass inline JSON (e.g. --${flag} '{...}'), @<file>, or - for stdin.`,
    });
  }
  const trimmed = raw.trim();
  let source: string;
  if (trimmed === "-") {
    source = await text(process.stdin);
  } else if (trimmed.startsWith("@")) {
    const filePath = trimmed.slice(1).trim();
    if (!filePath) {
      throw new FlamingoError("INVALID_QUERY", `--${flag} requires a file path after '@'.`, {
        details: { field, flag, value: raw },
        hint: `Pass inline JSON, '@path/to/${flag}.json', or - for stdin.`,
      });
    }
    const resolvedPath = resolve(ctx.cwd, filePath);
    try {
      source = await readFile(resolvedPath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const message =
        code === "ENOENT"
          ? `File not found for --${flag}: ${filePath}`
          : code === "EISDIR"
            ? `Expected a JSON file for --${flag}, but '${filePath}' is a directory.`
            : `Could not read --${flag} file '${filePath}': ${err instanceof Error ? err.message : String(err)}`;
      throw new FlamingoError("INVALID_QUERY", message, {
        details: { field, flag, file: filePath, ...(code ? { errno: code } : {}) },
      });
    }
  } else {
    source = raw;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(source);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `--${flag} must be valid JSON (or @<file>, or - for stdin).`, {
      details: { field, flag },
      hint: `Pass a valid JSON object (e.g. --${flag} '{...}'), @<file>, or - for stdin.`,
    });
  }

  if (parsedJson === null && opts.allowNull) return null;
  if (parsedJson === null || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `--${flag} must be a JSON object${opts.allowNull ? " or null" : ""}.`,
      {
        details: { field, flag },
      },
    );
  }
  return parsedJson as Record<string, unknown>;
}

const rulesFmtCommand: CliCommand = {
  path: ["rules", "fmt"],
  category: CATEGORY,
  summary: "Validate a rules file offline, or print its parsed JSON AST with --ast",
  positionals: [{ name: "rules" }],
  options: {
    ast: { type: "boolean", description: "Output the parsed JSON AST instead of rules source" },
  },
  async run(ctx, { positionals: [path], options }) {
    const source = await readRulesFile(path!);
    const parsed = parseRules(source);
    if (options.ast === true) {
      printJson(ctx.io, parsed);
      return;
    }
    ctx.io.stdout(source.trimEnd());
  },
};

const rulesStatusCommand: CliCommand = {
  path: ["rules", "status"],
  category: CATEGORY,
  summary: "Inspect the active Security Rules, indexes, and field settings",
  description:
    "Shortcut for rules_inspect({ siteId, action: 'get' }). Prints the active Security Rules source, JSON AST, version, indexes, indexedFields, fullTextFields, vectorFields, and whether the default rules hold where the source says nothing (defaults).",
  async run(ctx) {
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("rules_inspect", {
      siteId,
      action: "get",
    });
    printJson(ctx.io, result);
  },
};

const rulesAuditCommand: CliCommand = {
  path: ["rules", "audit"],
  category: CATEGORY,
  summary: "Audit active Security Rules for compile errors, overly broad writes, and empty rulesets",
  description:
    "Shortcut for rules_inspect({ siteId, action: 'audit' }). Exits with status 1 when the audit state is 'fail'.",
  async run(ctx) {
    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("rules_inspect", {
      siteId,
      action: "audit",
    });
    printJson(ctx.io, result);
    return result !== null && typeof result === "object" && (result as { state?: unknown }).state === "fail" ? 1 : 0;
  },
};

const rulesTestCommand: CliCommand = {
  path: ["rules", "test"],
  category: CATEGORY,
  summary: "Simulate a Security Rules check for <method> <path> against active or draft rules",
  description:
    "Shortcut for rules_inspect({ siteId, action: 'test', method, path, rules?, auth?, resource?, requestData? }). Validates method, path, draft rules file, and JSON inputs offline before contacting the server.",
  positionals: [{ name: "method" }, { name: "path" }],
  options: {
    rules: {
      type: "string",
      valueName: "file",
      description: "Optional local Security Rules file (or .json AST) to test instead of active rules",
    },
    auth: {
      type: "string",
      valueName: "json",
      description: "Simulated auth context as JSON object, @<file>, or - for stdin (omitted = caller)",
    },
    resource: {
      type: "string",
      valueName: "json",
      description: "Stored document ({ data, ownerId?, sessionId? } or null) as JSON, @<file>, or - for stdin",
    },
    data: {
      type: "string",
      valueName: "json",
      description: "Incoming request write data (request.resource.data) as JSON object, @<file>, or - for stdin",
    },
  },
  async run(ctx, { positionals: [rawMethod, rawPath], options }) {
    const method = parseRuleMethod(rawMethod);
    const path = parseTestPath(rawPath);
    const rules = await readDraftRulesOption(ctx, options.rules);
    const stdinFlags = (
      [
        ["--auth", options.auth],
        ["--resource", options.resource],
        ["--data", options.data],
      ] as const
    )
      .filter(([, value]) => typeof value === "string" && value.trim() === "-")
      .map(([flag]) => flag);
    if (stdinFlags.length > 1) {
      throw new FlamingoError("INVALID_QUERY", "At most one option (--auth, --resource, or --data) may read from stdin ('-').", {
        details: { options: stdinFlags },
        hint: "Pass inline JSON or @<file> for the other options.",
      });
    }
    const auth = await readJsonOption(ctx, options.auth, "auth", "auth");
    const resource = await readJsonOption(ctx, options.resource, "resource", "resource", { allowNull: true });
    const requestData = await readJsonOption(ctx, options.data, "data", "requestData", { allowNull: true });

    const candidate = {
      method,
      path,
      ...(rules !== undefined ? { rules } : {}),
      ...(auth !== undefined ? { auth } : {}),
      ...(resource !== undefined ? { resource } : {}),
      ...(requestData !== undefined ? { requestData } : {}),
    };
    const parsed = RulesTestInputSchema.safeParse(candidate);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
      throw new FlamingoError("INVALID_QUERY", `Invalid rules test input: ${issues.join("; ")}`, {
        details: {
          issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
        },
        hint: "Check --auth, --resource, and --data against 'npx @semistrict/flamingo schema rules_inspect'.",
      });
    }

    const siteId = await requireSiteId(ctx);
    const result = await (await ctx.connect()).call("rules_inspect", {
      siteId,
      action: "test",
      ...parsed.data,
    });
    printJson(ctx.io, result);
  },
};

export const RULES_COMMANDS = [
  rulesFmtCommand,
  rulesStatusCommand,
  rulesAuditCommand,
  rulesTestCommand,
] as const;
