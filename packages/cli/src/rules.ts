import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import {
  CompositeIndexSpecSchema,
  FullTextFieldsSpecSchema,
  RulesetAstSchema,
  IndexedFieldsSpecSchema,
  VectorFieldsSpecSchema,
  type DatabaseRulesBundle,
  type FullTextEncryptionReport,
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
  const active = await connection.call("rules_get", { databaseId });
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
 * Validate local rules (and indexes, else the database's current ones) with `rules_plan`, then
 * unless `dryRun` apply them with `rules_apply`, optionally after a checkpoint.
 */
export async function pushRules(
  connection: FlamingoConnection,
  databaseId: string,
  options: { rules: string; indexes?: string; checkpoint?: boolean; dryRun?: boolean },
): Promise<PushRulesResult> {
  const rules = await readRulesFile(options.rules);
  const indexes: IndexesFile = options.indexes
    ? IndexesFileSchema.parse(JSON.parse(await readFile(options.indexes, "utf8")))
    : await connection.call("rules_get", { databaseId });
  const bundle: DatabaseRulesBundle = {
    rules,
    indexes: indexes.indexes,
    indexedFields: indexes.indexedFields,
    fullTextFields: indexes.fullTextFields,
    vectorFields: indexes.vectorFields,
  };

  const plan = await connection.call("rules_plan", { databaseId, bundle });
  if (!plan.valid || options.dryRun) return { applied: false, plan };

  const checkpoint = options.checkpoint
    ? await connection.call("database_checkpoint", { databaseId, label: "pre-rules-push" })
    : undefined;
  const { version, fullTextEncryption } = await connection.call("rules_apply", { databaseId, bundle });
  return {
    applied: true,
    plan,
    version,
    ...(checkpoint ? { checkpointId: checkpoint.checkpointId } : {}),
    ...(fullTextEncryption ? { fullTextEncryption } : {}),
  };
}
