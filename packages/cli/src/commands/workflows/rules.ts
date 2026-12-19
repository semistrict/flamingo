import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { ZodError } from "zod";
import { parseRules, printRules } from "@flamingo/core";
import { FlamingoError, RulesTestInputSchema, type RuleMethod } from "@flamingo/protocol";
import { printJson, requireDatabaseId, type CliCommand, type CliContext } from "../../cli-command.ts";
import { pullRules, pushRules, readRulesFile } from "../../rules.ts";
import { RULES_OPTION, INDEXES_OPTION } from "./shared.ts";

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
      hint: "Pass a database-relative path such as 'tasks/t_1' or 'users/usr_1/notes/n1'.",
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
    const loaded = await readRulesFile(resolvedPath);
    return typeof loaded === "string" ? loaded : printRules(loaded);
  } catch (err) {
    if (err instanceof FlamingoError) throw err;
    if (err instanceof SyntaxError || err instanceof ZodError) {
      const issues =
        err instanceof ZodError
          ? err.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message }))
          : undefined;
      const summary =
        err instanceof ZodError
          ? issues!.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ")
          : err.message;
      throw new FlamingoError("INVALID_QUERY", `Invalid rules JSON AST in '--rules' file '${filePath}': ${summary}`, {
        details: { option: "--rules", path: filePath, ...(issues ? { issues } : {}) },
        hint: "Provide a valid Security Rules .rules file or a valid rules JSON AST (.json).",
      });
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    const message =
      code === "ENOENT"
        ? `Rules file not found: ${filePath}`
        : code === "EISDIR"
          ? `Expected a rules file path, but '${filePath}' is a directory.`
          : `Could not read --rules file '${filePath}': ${err instanceof Error ? err.message : String(err)}`;
    throw new FlamingoError("INVALID_QUERY", message, {
      details: { field: "rules", file: filePath, ...(code ? { errno: code } : {}) },
      hint: "Check that --rules points to a readable Security Rules file (or valid .json AST).",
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

const rulesPullCommand: CliCommand = {
  path: ["rules", "pull"],
  category: CATEGORY,
  summary: "Write the active rules and indexes to local files",
  options: { out: RULES_OPTION, indexes: INDEXES_OPTION },
  async run(ctx, { options }) {
    const paths = {
      rules: typeof options.out === "string" ? options.out : "flamingo.rules",
      indexes: typeof options.indexes === "string" ? options.indexes : "flamingo.indexes.json",
    };
    const databaseId = await requireDatabaseId(ctx);
    const { version } = await pullRules(await ctx.connect(), databaseId, paths);
    ctx.io.stderr(`Wrote rules (v${version}) to ${paths.rules} and indexes to ${paths.indexes}.`);
  },
};

const rulesPushCommand: CliCommand = {
  path: ["rules", "push"],
  category: CATEGORY,
  summary: "Validate and apply local rules (and indexes)",
  supportsDryRun: true,
  description:
    "<rules> is Security Rules source, or its JSON AST when the file ends in .json. Without --indexes the database keeps its current indexes.",
  positionals: [{ name: "rules" }],
  options: {
    indexes: INDEXES_OPTION,
    checkpoint: { type: "boolean", description: "Take a checkpoint before applying" },
  },
  async run(ctx, { positionals: [rules], options }) {
    const databaseId = await requireDatabaseId(ctx);
    const result = await pushRules(await ctx.connect(), databaseId, {
      rules: rules!,
      ...(typeof options.indexes === "string" ? { indexes: options.indexes } : {}),
      checkpoint: options.checkpoint === true,
      dryRun: options["dry-run"] === true,
    });
    if (!result.plan.valid) {
      ctx.io.stderr(JSON.stringify(result.plan, null, 2));
      return 1;
    }
    printJson(ctx.io, result);
  },
};

const rulesFmtCommand: CliCommand = {
  path: ["rules", "fmt"],
  category: CATEGORY,
  summary: "Print a rules file in canonical form, or as JSON AST with --ast (offline)",
  positionals: [{ name: "rules" }],
  options: {
    ast: { type: "boolean", description: "Output the parsed JSON AST instead of canonical source" },
  },
  async run(ctx, { positionals: [path], options }) {
    const rules = await readRulesFile(path!);
    const parsed = typeof rules === "string" ? parseRules(rules) : rules;
    if (options.ast === true) {
      printJson(ctx.io, parsed);
      return;
    }
    ctx.io.stdout(printRules(parsed).trimEnd());
  },
};

const rulesStatusCommand: CliCommand = {
  path: ["rules", "status"],
  category: CATEGORY,
  summary: "Inspect the active Security Rules, indexes, and field settings",
  description:
    "Shortcut for rules_inspect({ databaseId, action: 'get' }). Prints the active Security Rules source, JSON AST, version, indexes, indexedFields, fullTextFields, and vectorFields.",
  async run(ctx) {
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("rules_inspect", {
      databaseId,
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
    "Shortcut for rules_inspect({ databaseId, action: 'audit' }). Exits with status 1 when the audit state is 'fail'.",
  async run(ctx) {
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("rules_inspect", {
      databaseId,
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
    "Shortcut for rules_inspect({ databaseId, action: 'test', method, path, rules?, auth?, resource?, requestData? }). Validates method, path, draft rules file, and JSON inputs offline before contacting the server.",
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

    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("rules_inspect", {
      databaseId,
      action: "test",
      ...parsed.data,
    });
    printJson(ctx.io, result);
  },
};

export const RULES_COMMANDS = [
  rulesPullCommand,
  rulesPushCommand,
  rulesFmtCommand,
  rulesStatusCommand,
  rulesAuditCommand,
  rulesTestCommand,
] as const;
