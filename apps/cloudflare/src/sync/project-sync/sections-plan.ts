import type { SyncCommitOptions } from "@flamingo/core/ssh";
import {
  bindingSourceFile,
  FlamingoError,
  parseBindingDefinition,
  type ActiveRulesBundle,
  type AuthContext,
  type BindingDefinition,
  type CompositeIndexSpec,
  type DatabaseProjectManifest,
  type DatabaseTemplateInfo,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type InstalledBinding,
  type InstalledExtensionRecord,
  type RulesPlanResult,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import {
  canonicalizeRules,
  decodeUtf8,
  normalizeFullTextFields,
  normalizeIndexes,
  normalizeMatchFields,
  normalizeVectorFields,
  stableJson,
  type SyncBackend,
} from "./helpers.ts";

export interface DesiredRulesBundle {
  rules: string;
  indexes: CompositeIndexSpec[];
  indexedFields: IndexedFieldsSpec[];
  fullTextFields: FullTextFieldsSpec[];
  vectorFields: VectorFieldsSpec[];
}

export interface RulesSyncPlan {
  rulesChanged: boolean;
  desiredRulesBundle: DesiredRulesBundle | undefined;
  summary: string | null;
}

export interface ExtensionsSyncPlan {
  extensionsToInstall: string[];
  extensionsToRemove: string[];
  summary: string | null;
}

export interface BindingsSyncPlan {
  bindingsToInstall: Array<{ name: string; binding: BindingDefinition }>;
  bindingsToRemove: string[];
  summary: string | null;
}

export interface TemplateSyncPlan {
  templateChanged: boolean;
  summary: string | null;
}

export async function planRulesSync(
  backend: SyncBackend,
  auth: AuthContext,
  databaseId: string,
  opts: SyncCommitOptions,
  manifest: DatabaseProjectManifest | null,
  rulesRel: string,
  liveRules: ActiveRulesBundle,
): Promise<RulesSyncPlan> {
  const rulesFile = opts.files.get(rulesRel);
  const nextRules = rulesFile ? decodeUtf8(rulesFile.bytes) : liveRules.rules;
  const nextIndexes = manifest?.indexes ?? liveRules.indexes ?? [];
  const nextIndexedFields = manifest?.indexedFields ?? liveRules.indexedFields ?? [];
  const nextFullText = manifest?.fullTextFields ?? liveRules.fullTextFields ?? [];
  const nextVector = manifest?.vectorFields ?? liveRules.vectorFields ?? [];

  const desiredRulesBundle: DesiredRulesBundle = {
    rules: nextRules,
    indexes: nextIndexes,
    indexedFields: nextIndexedFields,
    fullTextFields: nextFullText,
    vectorFields: nextVector,
  };

  const sameRules = canonicalizeRules(nextRules) === canonicalizeRules(liveRules.rules);
  const sameIndexes =
    stableJson(normalizeIndexes(nextIndexes)) === stableJson(normalizeIndexes(liveRules.indexes ?? []));
  const sameIndexedFields =
    stableJson(normalizeMatchFields(nextIndexedFields)) ===
    stableJson(normalizeMatchFields(liveRules.indexedFields ?? []));
  const sameFullText =
    stableJson(normalizeFullTextFields(nextFullText)) ===
    stableJson(normalizeFullTextFields(liveRules.fullTextFields ?? []));
  const sameVector =
    stableJson(normalizeVectorFields(nextVector)) ===
    stableJson(normalizeVectorFields(liveRules.vectorFields ?? []));

  const rulesChanged = !(sameRules && sameIndexes && sameIndexedFields && sameFullText && sameVector);
  if (rulesChanged) {
    const plan: RulesPlanResult = await backend.rulesPlan(auth, { databaseId, bundle: desiredRulesBundle });
    if (!plan.valid) {
      const msg = plan.diagnostics
        .map((d) => (d.line ? `line ${d.line}:${d.column ?? 1}: ${d.message}` : d.message))
        .join("; ");
      throw new FlamingoError("INVALID_RULES", `Rules validation failed: ${msg}`);
    }
  }

  return {
    rulesChanged,
    desiredRulesBundle,
    summary: rulesChanged ? "rules: updated" : null,
  };
}

export function planExtensionsSync(
  opts: SyncCommitOptions,
  desired: readonly string[],
  liveExtensions: readonly InstalledExtensionRecord[],
): ExtensionsSyncPlan {
  const extensionsToInstall: string[] = [];
  const extensionsToRemove: string[] = [];

  const liveDbExts = liveExtensions.filter((e) => e.scope === "database");
  const liveIds = new Set(liveExtensions.map((e) => e.id));
  const liveSources = new Set(
    liveExtensions
      .map((e) => e.sourceUrl)
      .filter((s): s is string => typeof s === "string"),
  );
  for (const src of desired) {
    if (!liveIds.has(src) && !liveSources.has(src)) extensionsToInstall.push(src);
  }
  if (opts.prune) {
    const desiredSet = new Set(desired);
    for (const live of liveDbExts) {
      if (!desiredSet.has(live.id) && (!live.sourceUrl || !desiredSet.has(live.sourceUrl))) {
        extensionsToRemove.push(live.id);
      }
    }
  }

  const summary =
    extensionsToInstall.length > 0 || extensionsToRemove.length > 0
      ? `extensions: +${extensionsToInstall.length}/-${extensionsToRemove.length}`
      : null;

  return { extensionsToInstall, extensionsToRemove, summary };
}

export function planBindingsSync(
  opts: SyncCommitOptions,
  manifest: DatabaseProjectManifest | null,
  liveBindings: readonly InstalledBinding[],
): BindingsSyncPlan {
  const bindingsToInstall: Array<{ name: string; binding: BindingDefinition }> = [];
  const bindingsToRemove: string[] = [];

  const liveByName = new Map<string, InstalledBinding>(liveBindings.map((b) => [b.name, b]));
  const desiredBindings = new Map<string, BindingDefinition>();

  if (manifest?.bindings) {
    for (const [name, spec] of Object.entries(manifest.bindings)) {
      const srcPath = spec.source.replace(/^\/+/, "");
      const file = opts.files.get(srcPath);
      if (!file) {
        throw new FlamingoError("NOT_FOUND", `Binding '${name}' source file '${spec.source}' not found in sync tree.`);
      }
      desiredBindings.set(name, parseBindingDefinition(name, {
        description: spec.description,
        source: decodeUtf8(file.bytes),
      }));
    }
  } else {
    // No manifest uploaded (e.g. direct `scp bindings/foo.ts`): match live bindings by source filename
    for (const live of liveBindings) {
      const srcPath = bindingSourceFile(live.name);
      const file = opts.files.get(srcPath);
      if (file) {
        desiredBindings.set(live.name, parseBindingDefinition(live.name, {
          description: live.description,
          source: decodeUtf8(file.bytes),
        }));
      }
    }
  }

  for (const [name, desired] of [...desiredBindings.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const live = liveByName.get(name);
    if (!live || live.description !== desired.description || live.source !== desired.source) {
      bindingsToInstall.push({ name, binding: desired });
    }
  }

  for (const live of liveBindings) {
    const srcPath = bindingSourceFile(live.name);
    if (!desiredBindings.has(live.name) && (opts.prune || opts.deletedPaths.has(srcPath))) {
      bindingsToRemove.push(live.name);
    }
  }

  const summary =
    bindingsToInstall.length > 0 || bindingsToRemove.length > 0
      ? `bindings: ${bindingsToInstall.length} updated, ${bindingsToRemove.length} removed`
      : null;

  return { bindingsToInstall, bindingsToRemove, summary };
}

export function planTemplateSync(
  databaseId: string,
  manifest: DatabaseProjectManifest,
  liveTemplates: readonly DatabaseTemplateInfo[],
): TemplateSyncPlan {
  const current = liveTemplates.find((t) => t.databaseId === databaseId) ?? null;
  const desired = manifest.template ?? null;
  const templateChanged =
    desired === null
      ? current !== null
      : current === null ||
        current.title !== desired.title ||
        (current.description ?? "") !== (desired.description ?? "");

  return {
    templateChanged,
    summary: templateChanged ? (desired ? "template: updated" : "template: cleared") : null,
  };
}
