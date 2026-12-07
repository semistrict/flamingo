import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { fullTextMarkerDiagnostics } from "@flamingo/core";
import {
  CompositeIndexSpecSchema,
  FullTextFieldsSpecSchema,
  RulesetAstSchema,
  IndexedFieldsSpecSchema,
  VectorFieldsSpecSchema,
  FlamingoError,
  type ActiveRulesBundle,
  type CheckpointRecord,
  type DatabaseRulesBundle,
  type FullTextEncryptionReport,
  type FullTextFieldsSpec,
  type RulesApplyResult,
  type RulesetAst,
  type RulesPlanResult,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "./connection.ts";

/** `flamingo.indexes.json`: a database's indexes, kept next to its rules. */
export const IndexesFileSchema = z.object({
  indexes: z.array(CompositeIndexSpecSchema).default([]),
  indexedFields: z.array(IndexedFieldsSpecSchema).default([]),
  fullTextFields: z.array(FullTextFieldsSpecSchema).default([]),
  vectorFields: z.array(VectorFieldsSpecSchema).default([]),
});
type IndexesFile = z.infer<typeof IndexesFileSchema>;

/**
 * Refuse local full-text entries without `unencrypted: true` before anything reaches the database,
 * naming the file (`where`) and exactly what to add: every database encrypts its data, and stores
 * a full-text entry's text unencrypted only when the entry says so. Files are never rewritten.
 */
export function assertFullTextMarkers(specs: readonly FullTextFieldsSpec[], where: string): void {
  const diagnostics = fullTextMarkerDiagnostics(specs, `${where} fullTextFields`);
  if (diagnostics.length === 0) return;
  throw new FlamingoError("INVALID_RULES", diagnostics.map((d) => d.message).join("\n"), {
    details: { diagnostics },
    hint: `Add "unencrypted": true to each fullTextFields entry in ${where} whose fields may be stored unencrypted for search, or remove the entry, then push again.`,
  });
}

/** Refuse a `rules_plan` that found the bundle invalid, with its diagnostics. */
export function assertPlanValid(plan: RulesPlanResult): void {
  if (plan.valid) return;
  const lines = plan.diagnostics.map((d) => (d.line ? `${d.message} (line ${d.line}, column ${d.column})` : d.message));
  throw new FlamingoError("INVALID_RULES", `Rules are invalid:\n${lines.join("\n")}`, { details: { diagnostics: plan.diagnostics } });
}

/** Rules source text, or a JSON AST when the file ends in `.json`. */
export async function readRulesFile(path: string): Promise<string | RulesetAst> {
  const text = await readFile(path, "utf8");
  return path.endsWith(".json") ? RulesetAstSchema.parse(JSON.parse(text)) : text;
}

/** Write a database's active rules and its indexes to local files. */
export async function pullRules(
  connection: FlamingoConnection,
  databaseId: string,
  paths: { rules: string; indexes: string },
): Promise<{ version: number }> {
  const active = (await connection.call("rules_inspect", { databaseId, action: "get" })) as ActiveRulesBundle;
  const indexes: IndexesFile = {
    indexes: active.indexes,
    indexedFields: active.indexedFields,
    fullTextFields: active.fullTextFields,
    vectorFields: active.vectorFields,
  };
  await writeFile(paths.rules, active.rules, "utf8");
  await writeFile(paths.indexes, `${JSON.stringify(indexes, null, 2)}\n`, "utf8");
  return { version: active.version };
}

export type PushRulesResult =
  | { applied: false; plan: RulesPlanResult }
  | { applied: true; plan: RulesPlanResult; version: number; checkpointId?: string; fullTextEncryption?: FullTextEncryptionReport };

/**
 * Validate local rules (and indexes, else the database's current ones) with `rules_inspect(plan)`, then
 * unless `dryRun` apply them with `rules_manage(apply)`, optionally after a checkpoint.
 */
export async function pushRules(
  connection: FlamingoConnection,
  databaseId: string,
  options: { rules: string; indexes?: string; checkpoint?: boolean; dryRun?: boolean },
): Promise<PushRulesResult> {
  const rules = await readRulesFile(options.rules);
  const indexes: IndexesFile = options.indexes
    ? IndexesFileSchema.parse(JSON.parse(await readFile(options.indexes, "utf8")))
    : ((await connection.call("rules_inspect", { databaseId, action: "get" })) as ActiveRulesBundle);
  if (options.indexes) assertFullTextMarkers(indexes.fullTextFields, basename(options.indexes));
  const bundle: DatabaseRulesBundle = {
    rules,
    indexes: indexes.indexes,
    indexedFields: indexes.indexedFields,
    fullTextFields: indexes.fullTextFields,
    vectorFields: indexes.vectorFields,
  };

  const plan = (await connection.call("rules_inspect", { databaseId, action: "plan", bundle })) as RulesPlanResult;
  if (!plan.valid || options.dryRun) return { applied: false, plan };

  const checkpoint = options.checkpoint
    ? ((await connection.call("database_manage", {
        action: "checkpoint",
        databaseId,
        label: "pre-rules-push",
      })) as CheckpointRecord)
    : undefined;
  const { version, fullTextEncryption } = (await connection.call("rules_manage", {
    databaseId,
    action: "apply",
    bundle,
  })) as RulesApplyResult;
  return {
    applied: true,
    plan,
    version,
    ...(checkpoint ? { checkpointId: checkpoint.checkpointId } : {}),
    ...(fullTextEncryption ? { fullTextEncryption } : {}),
  };
}
