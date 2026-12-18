import { parseRules, printRules } from "@flamingo/core";
import { printJson, requireDatabaseId, type CliCommand } from "../../cli-command.ts";
import { pullRules, pushRules, readRulesFile } from "../../rules.ts";
import { RULES_OPTION, INDEXES_OPTION } from "./shared.ts";

const rulesPullCommand: CliCommand = {
  path: ["rules", "pull"],
  category: "Security Rules & Indexes",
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
  category: "Security Rules & Indexes",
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
  category: "Security Rules & Indexes",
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

export const RULES_COMMANDS = [rulesPullCommand, rulesPushCommand, rulesFmtCommand] as const;
