import { basename } from "node:path";
import {
  FlamingoError,
  MAX_BATCH_OPS,
  type ActiveRulesBundle,
  type BatchOperation,
  type CheckpointRecord,
  type CompositeIndexSpec,
  type DatabaseTemplateInfo,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type InstalledBinding,
  type InstalledExtensionRecord,
  type PageApi,
  type ProjectSeedDocument,
  type RulesApplyResult,
  type RulesPlanResult,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "../connection.ts";
import { pushPagesDirectory, type PushPagesResult } from "../pages.ts";
import { assertPlanValid } from "../rules.ts";
import { loadProject, loadSeedDocuments } from "./load.ts";
import {
  canonicalizeRules,
  normalizeApiForComparison,
  normalizeFullTextFields,
  normalizeIndexes,
  normalizeMatchFields,
  normalizeVectorFields,
  resolveApiForInstall,
  sameBinding,
  stableJson,
} from "./normalize.ts";
import {
  resolveActiveSections,
  sectionEnabled,
  type LiveApiRecord,
  type SyncProjectOptions,
  type SyncProjectResult,
} from "./types.ts";

interface DesiredRulesBundle {
  rules: string;
  indexes: CompositeIndexSpec[];
  indexedFields: IndexedFieldsSpec[];
  fullTextFields: FullTextFieldsSpec[];
  vectorFields: VectorFieldsSpec[];
}

interface SyncPlan {
  hasChanges: boolean;
  rules?: { changed: boolean; bundle: DesiredRulesBundle };
  extensions?: { installed: string[]; unchanged: string[]; removed: string[] };
  apis?: {
    toInstall: Array<{ id: string; api: PageApi }>;
    unchanged: string[];
    removed: string[];
    preservedSecrets: string[];
    unsetSecrets: string[];
  };
  bindings?: { installed: string[]; unchanged: string[]; removed: string[] };
  pagesPreview?: PushPagesResult;
  template?: { changed: boolean; current: DatabaseTemplateInfo | null };
  seed?: { docsToCreate: ProjectSeedDocument[]; skipped: number; total: number };
}

function buildSyncResult(params: {
  projectDir: string;
  manifestPath: string;
  databaseId: string;
  dryRun: boolean;
  checkpointId?: string;
  plan: SyncPlan;
  appliedRulesVersion?: number;
  pagesResult?: PushPagesResult;
  appliedTemplate?: DatabaseTemplateInfo | null;
}): SyncProjectResult {
  const { plan, dryRun } = params;
  const applied = !dryRun;

  return {
    projectDir: params.projectDir,
    manifestPath: params.manifestPath,
    databaseId: params.databaseId,
    dryRun,
    hasChanges: plan.hasChanges,
    ...(params.checkpointId ? { checkpointId: params.checkpointId } : {}),
    ...(plan.rules
      ? {
          rules: {
            changed: plan.rules.changed,
            applied: applied && plan.rules.changed,
            ...(params.appliedRulesVersion !== undefined ? { version: params.appliedRulesVersion } : {}),
            indexesCount: plan.rules.bundle.indexes.length,
          },
        }
      : {}),
    ...(plan.extensions
      ? {
          extensions: {
            changed: plan.extensions.installed.length > 0 || plan.extensions.removed.length > 0,
            applied: applied && (plan.extensions.installed.length > 0 || plan.extensions.removed.length > 0),
            installed: plan.extensions.installed,
            unchanged: plan.extensions.unchanged,
            removed: plan.extensions.removed,
          },
        }
      : {}),
    ...(plan.apis
      ? {
          apis: {
            installed: plan.apis.toInstall.map((a) => a.id),
            unchanged: plan.apis.unchanged,
            removed: plan.apis.removed,
            preservedSecrets: plan.apis.preservedSecrets,
            unsetSecrets: plan.apis.unsetSecrets,
          },
        }
      : {}),
    ...(plan.bindings ? { bindings: plan.bindings } : {}),
    ...(params.pagesResult ? { pages: params.pagesResult } : {}),
    ...(plan.template
      ? {
          template: {
            changed: plan.template.changed,
            applied: applied && plan.template.changed,
            template: applied ? (params.appliedTemplate ?? null) : plan.template.current,
          },
        }
      : {}),
    ...(plan.seed
      ? {
          seed: {
            created: plan.seed.docsToCreate.length,
            skipped: plan.seed.skipped,
            total: plan.seed.total,
          },
        }
      : {}),
  };
}

/** Diff or sync an on-disk Flamingo project directory against a live database. */
export async function syncProject(
  connection: FlamingoConnection,
  databaseId: string,
  dir: string,
  options: SyncProjectOptions = {},
): Promise<SyncProjectResult> {
  const project = await loadProject(dir);
  const { manifest } = project;
  const dryRun = Boolean(options.dryRun);
  const prune = Boolean(options.prune);
  const force = Boolean(options.force);
  const env = options.env ?? process.env;

  const { wantRules, wantExtensions, wantApis, wantBindings, wantPages, wantTemplate } = resolveActiveSections(
    project,
    options.only,
  );
  const wantSeed = Boolean(options.seed) && sectionEnabled(options.only, "seed");

  // 1. Inspect live state in parallel for all enabled sections
  const [liveRules, liveExtensionsRes, liveApisRes, liveBindingsRes, liveTemplates] = await Promise.all([
    wantRules
      ? (connection.call("rules_inspect", { databaseId, action: "get" }) as Promise<ActiveRulesBundle>)
      : Promise.resolve(null),
    wantExtensions
      ? (connection.call("extensions_manage", { action: "list", databaseId }) as Promise<{
          extensions: InstalledExtensionRecord[];
        }>)
      : Promise.resolve(null),
    wantApis
      ? (connection.call("apis_manage", { databaseId, action: "list" }) as Promise<{ apis: LiveApiRecord[] }>)
      : Promise.resolve(null),
    wantBindings
      ? (connection.call("bindings_manage", { databaseId, action: "list" }) as Promise<{ bindings: InstalledBinding[] }>)
      : Promise.resolve(null),
    wantTemplate
      ? (connection.call("org_inspect", { section: "templates" }) as Promise<DatabaseTemplateInfo[]>)
      : Promise.resolve(null),
  ]);

  // 2. Plan every section BEFORE mutating anything
  const plan: SyncPlan = { hasChanges: false };

  // 2a. Rules & Indexes plan
  if (wantRules && liveRules) {
    const nextRules = project.rulesSource ?? liveRules.rules;
    const nextIndexes = manifest.indexes ?? liveRules.indexes ?? [];
    const nextIndexedFields = manifest.indexedFields ?? liveRules.indexedFields ?? [];
    const nextFullText = manifest.fullTextFields ?? liveRules.fullTextFields ?? [];
    const nextVector = manifest.vectorFields ?? liveRules.vectorFields ?? [];

    const bundle: DesiredRulesBundle = {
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

    const changed = force || !(sameRules && sameIndexes && sameIndexedFields && sameFullText && sameVector);
    if (changed) {
      // Validate server-side with rules_inspect(plan) before taking a checkpoint or mutating anything
      const serverPlan = (await connection.call("rules_inspect", {
        databaseId,
        action: "plan",
        bundle,
      })) as RulesPlanResult;
      assertPlanValid(serverPlan);
      plan.hasChanges = true;
    }
    plan.rules = { changed, bundle };
  }

  // 2b. Extensions plan
  if (wantExtensions && liveExtensionsRes) {
    const installed: string[] = [];
    const unchanged: string[] = [];
    const removed: string[] = [];
    const desired = manifest.extensions ?? [];
    const liveDbExts = liveExtensionsRes.extensions.filter((e) => e.scope === "database");
    const liveIds = new Set(liveExtensionsRes.extensions.map((e) => e.id));
    const liveSources = new Set(
      liveExtensionsRes.extensions.map((e) => e.sourceUrl).filter((s): s is string => typeof s === "string"),
    );
    for (const src of desired) {
      const already = liveIds.has(src) || liveSources.has(src);
      if (force || !already) {
        installed.push(src);
      } else {
        unchanged.push(src);
      }
    }
    if (prune) {
      const desiredSet = new Set(desired);
      for (const live of liveDbExts) {
        if (!desiredSet.has(live.id) && (!live.sourceUrl || !desiredSet.has(live.sourceUrl))) {
          removed.push(live.id);
        }
      }
    }
    if (installed.length > 0 || removed.length > 0) plan.hasChanges = true;
    plan.extensions = { installed, unchanged, removed };
  }

  // 2c. APIs plan
  if (wantApis && liveApisRes) {
    const toInstall: Array<{ id: string; api: PageApi }> = [];
    const unchanged: string[] = [];
    const removed: string[] = [];
    const preservedSecrets: string[] = [];
    const unsetSecrets: string[] = [];

    const liveById = new Map<string, LiveApiRecord>(liveApisRes.apis.map((a) => [a.id, a]));
    for (const [id, spec] of Object.entries(project.apis).sort(([a], [b]) => a.localeCompare(b))) {
      const existing = liveById.get(id);
      const resolved = resolveApiForInstall(id, spec, existing, env);
      preservedSecrets.push(...resolved.preservedSecrets);
      unsetSecrets.push(...resolved.unsetSecrets);
      const isUnchanged =
        !force &&
        !resolved.hasSecretWrite &&
        existing !== undefined &&
        stableJson(normalizeApiForComparison(resolved.api as unknown as LiveApiRecord)) ===
          stableJson(normalizeApiForComparison(existing));
      if (isUnchanged) {
        unchanged.push(id);
      } else {
        toInstall.push({ id, api: resolved.api });
      }
    }
    if (prune) {
      for (const liveId of [...liveById.keys()].sort()) {
        if (!(liveId in project.apis)) removed.push(liveId);
      }
    }
    if (toInstall.length > 0 || removed.length > 0) plan.hasChanges = true;
    plan.apis = { toInstall, unchanged, removed, preservedSecrets, unsetSecrets };
  }

  // 2d. Bindings plan
  if (wantBindings && liveBindingsRes) {
    const installed: string[] = [];
    const unchanged: string[] = [];
    const removed: string[] = [];
    const liveByName = new Map(liveBindingsRes.bindings.map((b) => [b.name, b]));
    for (const [name, desired] of Object.entries(project.bindings).sort(([a], [b]) => a.localeCompare(b))) {
      const live = liveByName.get(name);
      if (!force && live && sameBinding(desired, live)) {
        unchanged.push(name);
      } else {
        installed.push(name);
      }
    }
    if (prune) {
      for (const name of [...liveByName.keys()].sort()) {
        if (!(name in project.bindings)) removed.push(name);
      }
    }
    if (installed.length > 0 || removed.length > 0) plan.hasChanges = true;
    plan.bindings = { installed, unchanged, removed };
  }

  // 2e. Pages plan (dry-run check first so we know whether to checkpoint!)
  const pagesOptions = project.pagesDir
    ? {
        spa: manifest.pages?.spa,
        hideChrome: manifest.pages?.hideChrome,
        theme: manifest.pages?.theme,
        cacheControl: manifest.pages?.cacheControl,
        alwaysAsset: manifest.pages?.alwaysAsset,
        ignore: manifest.pages?.ignore,
        routes: manifest.pages?.routes,
        ignoreHtmlErrors: options.ignoreHtmlErrors === true || manifest.pages?.lint === false,
        prune,
        force,
        fetch: options.fetch,
      }
    : undefined;

  if (wantPages && project.pagesDir && pagesOptions) {
    plan.pagesPreview = await pushPagesDirectory(connection, databaseId, project.pagesDir, {
      ...pagesOptions,
      dryRun: true,
    });
    if (plan.pagesPreview.uploaded > 0 || plan.pagesPreview.pruned > 0) plan.hasChanges = true;
  }

  // 2f. Template plan
  if (wantTemplate && liveTemplates) {
    const current = liveTemplates.find((t) => t.databaseId === databaseId) ?? null;
    const desired = manifest.template ?? null;
    const changed =
      desired === null
        ? force || current !== null
        : force ||
          current === null ||
          current.title !== desired.title ||
          (current.description ?? "") !== (desired.description ?? "");
    if (changed) plan.hasChanges = true;
    plan.template = { changed, current };
  }

  // 2g. Seed plan (only when --seed is explicitly passed)
  if (wantSeed) {
    if (!project.seedPath) {
      throw new FlamingoError(
        "NOT_FOUND",
        `--seed was passed but no seed file (seed.jsonc / seed.json) was found in '${project.dir}'.`,
      );
    }
    const docs = await loadSeedDocuments(project.seedPath);
    const existingByPath = new Set<string>();
    const collectionsWithIds = [...new Set(docs.filter((d) => d.id).map((d) => d.collection))];
    for (const col of collectionsWithIds) {
      let cursor: string | null = null;
      do {
        const res = (await connection.call("records_query", {
          databaseId,
          collection: col,
          limit: 100,
          cursor,
        })) as { records: Array<{ path: string }>; nextCursor: string | null };
        for (const r of res.records) existingByPath.add(r.path);
        cursor = res.nextCursor;
      } while (cursor);
    }
    const docsToCreate: ProjectSeedDocument[] = [];
    let skipped = 0;
    for (const doc of docs) {
      if (doc.id && existingByPath.has(`${doc.collection}/${doc.id}`)) {
        skipped += 1;
      } else {
        docsToCreate.push(doc);
      }
    }
    if (docsToCreate.length > 0) plan.hasChanges = true;
    plan.seed = { docsToCreate, skipped, total: docs.length };
  }

  // 3. Dry-run exits before any writes or checkpoints
  if (dryRun) {
    return buildSyncResult({
      projectDir: project.dir,
      manifestPath: project.manifestPath,
      databaseId,
      dryRun: true,
      plan,
      pagesResult: plan.pagesPreview,
    });
  }

  // 4. Take an automatic safety checkpoint before applying mutations (unless --no-checkpoint or freshly created DB)
  let checkpointId: string | undefined;
  if (plan.hasChanges && !options.noCheckpoint && !options.isNewDatabase) {
    const label = `sync ${manifest.name ?? basename(project.dir)}`;
    const cp = (await connection.call("database_manage", {
      action: "checkpoint",
      databaseId,
      label,
    })) as CheckpointRecord;
    checkpointId = cp.checkpointId;
  }

  // 5. Apply in safe dependency order
  let appliedRulesVersion: number | undefined;
  if (plan.rules?.changed) {
    const res = (await connection.call("rules_manage", {
      databaseId,
      action: "apply",
      bundle: plan.rules.bundle,
    })) as RulesApplyResult;
    appliedRulesVersion = res.version;
  }

  if (plan.extensions) {
    for (const source of plan.extensions.installed) {
      await connection.call("extensions_manage", {
        action: "install",
        databaseId,
        scope: "database",
        source,
      });
    }
    for (const extensionId of plan.extensions.removed) {
      await connection.call("extensions_manage", {
        action: "remove",
        databaseId,
        scope: "database",
        extensionId,
      });
    }
  }

  if (plan.apis) {
    for (const item of plan.apis.toInstall) {
      await connection.call("apis_manage", {
        databaseId,
        action: "install",
        id: item.id,
        api: item.api,
      });
    }
    for (const id of plan.apis.removed) {
      await connection.call("apis_manage", { databaseId, action: "remove", id });
    }
  }

  // Bindings after APIs: a binding's fetch() reaches the outside APIs installed in flamingo:apis.
  if (plan.bindings) {
    for (const name of plan.bindings.installed) {
      await connection.call("bindings_manage", { databaseId, action: "install", name, binding: project.bindings[name] });
    }
    for (const name of plan.bindings.removed) {
      await connection.call("bindings_manage", { databaseId, action: "remove", name });
    }
  }

  let pagesResult = plan.pagesPreview;
  if (wantPages && project.pagesDir && pagesOptions && plan.pagesPreview && (plan.pagesPreview.uploaded > 0 || plan.pagesPreview.pruned > 0)) {
    pagesResult = await pushPagesDirectory(connection, databaseId, project.pagesDir, {
      ...pagesOptions,
      dryRun: false,
    });
  } else if (pagesResult) {
    pagesResult = { ...pagesResult, dryRun: false };
    delete pagesResult.dryRun;
  }

  let appliedTemplate: DatabaseTemplateInfo | null = plan.template?.current ?? null;
  if (plan.template?.changed) {
    appliedTemplate = (await connection.call("database_manage", {
      action: "update",
      databaseId,
      template: manifest.template ?? null,
    })) as DatabaseTemplateInfo | null;
  }

  if (plan.seed && plan.seed.docsToCreate.length > 0) {
    const ops: BatchOperation[] = plan.seed.docsToCreate.map((doc) => ({
      op: "create",
      collection: doc.collection,
      ...(doc.id ? { id: doc.id } : {}),
      data: doc.data,
    }));
    for (let i = 0; i < ops.length; i += MAX_BATCH_OPS) {
      await connection.call("records_mutate", { databaseId, operations: ops.slice(i, i + MAX_BATCH_OPS) });
    }
  }

  return buildSyncResult({
    projectDir: project.dir,
    manifestPath: project.manifestPath,
    databaseId,
    dryRun: false,
    checkpointId,
    plan,
    appliedRulesVersion,
    pagesResult,
    appliedTemplate,
  });
}
