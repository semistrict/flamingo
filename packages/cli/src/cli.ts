import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createClient, type FlamingoClient } from "@flamingo/client";
import { parseRules, printRules } from "@flamingo/core";
import {
  CompositeIndexSpecSchema,
  FullTextFieldsSpecSchema,
  RulesetAstSchema,
  UnindexedFieldsSpecSchema,
  VectorFieldsSpecSchema,
  type DatabaseRulesBundle,
  type RulesetAst,
} from "@flamingo/protocol";
import { z } from "zod";
import { pushPagesDirectory } from "./pages.ts";

export interface CliIo {
  stdout: (msg: string) => void;
  stderr: (msg: string) => void;
  env: Record<string, string | undefined>;
}

const HELP_TEXT = `Flamingo CLI

Usage:
  flamingo pages push <dir> [--spa] [--prune] [--always-asset]
  flamingo rules pull [--out flamingo.rules] [--indexes flamingo.indexes.json]
  flamingo rules plan <rules> [--indexes flamingo.indexes.json]
  flamingo rules push <rules> [--indexes flamingo.indexes.json] [--checkpoint]
  flamingo rules ast <rules>       Print the JSON AST of a rules file (offline)
  flamingo rules fmt <rules>       Print canonical rules source (offline)
  flamingo audit
  flamingo checkpoint [label]
  flamingo rollback <checkpointId>
  flamingo usage
  flamingo dev

<rules> is Security Rules source, or its JSON AST when the file ends in .json.
Without --indexes, plan/push keep the database's current indexes.

Global flags (or env vars):
  --url <url>       FLAMINGO_URL (default: http://127.0.0.1:8787)
  --tenant <id>     FLAMINGO_TENANT_ID
  --db <id>         FLAMINGO_DATABASE_ID
  --token <token>   FLAMINGO_TOKEN
`;

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function requireClient(
  flags: Record<string, string | boolean>,
  env: Record<string, string | undefined>,
  factory?: (cfg: { url: string; tenantId: string; databaseId: string; token: string }) => FlamingoClient,
): { client: FlamingoClient; url: string; tenantId: string; databaseId: string } {
  const url = String(flags.url || env.FLAMINGO_URL || "http://127.0.0.1:8787");
  const tenantId = String(flags.tenant || env.FLAMINGO_TENANT_ID || "");
  const databaseId = String(flags.db || env.FLAMINGO_DATABASE_ID || "");
  const token = String(flags.token || env.FLAMINGO_TOKEN || "");

  if (!tenantId || !databaseId || !token) {
    throw new Error(
      "Missing required --tenant (FLAMINGO_TENANT_ID), --db (FLAMINGO_DATABASE_ID), or --token (FLAMINGO_TOKEN).",
    );
  }
  const client = factory
    ? factory({ url, tenantId, databaseId, token })
    : createClient({ url, tenantId, databaseId, getToken: () => token });
  return { client, url, tenantId, databaseId };
}

export async function runCli(
  argv: string[],
  io: CliIo = {
    stdout: (m) => process.stdout.write(`${m}\n`),
    stderr: (m) => process.stderr.write(`${m}\n`),
    env: process.env,
  },
  clientFactory?: (cfg: {
    url: string;
    tenantId: string;
    databaseId: string;
    token: string;
  }) => FlamingoClient,
): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const [cmd, sub, arg3] = positionals;

  if (!cmd || cmd === "help" || flags.help) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  try {
    if (cmd === "dev") {
      return await new Promise<number>((resolve) => {
        const child = spawn("pnpm", ["--filter", "@flamingo/cloudflare", "dev"], {
          stdio: "inherit",
        });
        child.on("close", (code) => resolve(code ?? 0));
      });
    }

    if (cmd === "rules" && (sub === "ast" || sub === "fmt")) {
      if (!arg3) throw new Error(`Usage: flamingo rules ${sub} <rules>`);
      const rules = await readRulesFile(arg3);
      const ast = typeof rules === "string" ? parseRules(rules) : rules;
      io.stdout(sub === "ast" ? JSON.stringify(ast, null, 2) : printRules(ast).trimEnd());
      return 0;
    }

    const { client, url, tenantId, databaseId } = requireClient(flags, io.env, clientFactory);

    if (cmd === "pages" && sub === "push") {
      if (!arg3) throw new Error("Usage: flamingo pages push <dir>");
      const res = await pushPagesDirectory(client, arg3, {
        spa: Boolean(flags.spa),
        prune: Boolean(flags.prune),
        alwaysAsset: Boolean(flags["always-asset"]),
      });
      io.stdout(
        JSON.stringify(
          {
            ...res,
            siteUrl: `${url.replace(/\/+$/, "")}/sites/${tenantId}/${databaseId}/`,
          },
          null,
          2,
        ),
      );
      return 0;
    }

    if (cmd === "rules" && sub === "pull") {
      const rulesPath = typeof flags.out === "string" ? flags.out : "flamingo.rules";
      const indexesPath = typeof flags.indexes === "string" ? flags.indexes : "flamingo.indexes.json";
      const active = await client.admin.rulesGet();
      await writeFile(rulesPath, active.rules, "utf8");
      const indexes = {
        indexes: active.indexes,
        unindexedFields: active.unindexedFields,
        fullTextFields: active.fullTextFields,
        vectorFields: active.vectorFields,
      };
      await writeFile(indexesPath, `${JSON.stringify(indexes, null, 2)}\n`, "utf8");
      io.stdout(`Wrote rules (v${active.version}) to ${rulesPath} and indexes to ${indexesPath}`);
      return 0;
    }

    if (cmd === "rules" && (sub === "plan" || sub === "push")) {
      if (!arg3) throw new Error(`Usage: flamingo rules ${sub} <rules> [--indexes <file>]`);
      const rules = await readRulesFile(arg3);
      const indexes =
        typeof flags.indexes === "string"
          ? IndexesFileSchema.parse(JSON.parse(await readFile(flags.indexes, "utf8")))
          : await client.admin.rulesGet();
      const bundle: DatabaseRulesBundle = {
        rules,
        indexes: indexes.indexes,
        unindexedFields: indexes.unindexedFields,
        fullTextFields: indexes.fullTextFields,
        vectorFields: indexes.vectorFields,
      };
      const plan = await client.admin.rulesPlan(bundle);
      if (!plan.valid) {
        io.stderr(JSON.stringify(plan, null, 2));
        return 1;
      }
      if (sub === "plan") {
        io.stdout(JSON.stringify(plan, null, 2));
        return 0;
      }
      let checkpointId: string | undefined;
      if (flags.checkpoint) {
        const chk = await client.admin.checkpoint("pre-rules-push");
        checkpointId = chk.checkpointId;
      }
      const applied = await client.admin.rulesApply(bundle);
      io.stdout(JSON.stringify({ ...applied, checkpointId }, null, 2));
      return 0;
    }

    if (cmd === "audit") {
      const report = await client.admin.securityAudit();
      io.stdout(JSON.stringify(report, null, 2));
      return report.state === "fail" ? 1 : 0;
    }

    if (cmd === "checkpoint") {
      const chk = await client.admin.checkpoint(sub);
      io.stdout(JSON.stringify(chk, null, 2));
      return 0;
    }

    if (cmd === "rollback") {
      if (!sub) throw new Error("Usage: flamingo rollback <checkpointId>");
      const res = await client.admin.rollback(sub);
      io.stdout(JSON.stringify(res, null, 2));
      return 0;
    }

    if (cmd === "usage") {
      const report = await client.tenant.usageReport(databaseId);
      io.stdout(JSON.stringify(report, null, 2));
      return 0;
    }

    io.stderr(`Unknown command: ${positionals.join(" ")}`);
    io.stdout(HELP_TEXT);
    return 1;
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const IndexesFileSchema = z.object({
  indexes: z.array(CompositeIndexSpecSchema).default([]),
  unindexedFields: z.array(UnindexedFieldsSpecSchema).default([]),
  fullTextFields: z.array(FullTextFieldsSpecSchema).default([]),
  vectorFields: z.array(VectorFieldsSpecSchema).default([]),
});

/** Rules source text, or a JSON AST when the file ends in `.json`. */
async function readRulesFile(path: string): Promise<string | RulesetAst> {
  const text = await readFile(path, "utf8");
  return path.endsWith(".json") ? RulesetAstSchema.parse(JSON.parse(text)) : text;
}
