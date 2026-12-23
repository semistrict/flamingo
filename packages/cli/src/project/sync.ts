import { basename } from "node:path";
import { prepareRulesBundle } from "@flamingo/core";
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
  type PageApi,
  type ProjectSeedDocument,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "../connection.ts";
import { pushConfigFilesToGitMain } from "../git-deploy.ts";
import { pushPagesDirectory, type PushPagesResult } from "../pages.ts";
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

  const { wantRules, wantApis, wantBindings, wantPages, wantTemplate } = resolveActiveSections(
    project,
    options.only,
  );
  const wantSeed = Boolean(options.seed) && sectionEnabled(options.only, "seed");

  // 1. Inspect live state in parallel for all enabled sections
  const [liveRules, liveApisRes, liveBindingsRes, liveTemplates] = await Promise.all([
    wantRules
      ? (connection.call("rules_inspect", { databaseId, action: "get" }) as Promise<ActiveRulesBundle>)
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
      const prepared = prepareRulesBundle(bundle);
      if (!prepared.ok) {
        const lines = prepared.diagnostics.map((d) => (d.line ? `${d.message} (line ${d.line}, column ${d.column})` : d.message));
        throw new FlamingoError("INVALID_RULES", `Rules are invalid:\n${lines.join("\n")}`, {
          details: { diagnostics: prepared.diagnostics },
        });
      }
      plan.hasChanges = true;
    }
    plan.rules = { changed, bundle };
  }

  // 2b. APIs plan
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
  const hasGitConfigChanges = Boolean(
    plan.rules?.changed ||
      (plan.apis && (plan.apis.toInstall.length > 0 || plan.apis.removed.length > 0)) ||
      (plan.bindings && (plan.bindings.installed.length > 0 || plan.bindings.removed.length > 0)),
  );
  if (hasGitConfigChanges) {
    if (!options.gitUrl || !options.token) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "Security Rules, outside APIs, and stored bindings are deployed via Git. Commit flamingo.rules, flamingo.jsonc, apis/*, and bindings/* and push to the database's Git remote.",
      );
    }
    const gitFiles = new Map<string, string>();
    if (plan.rules) {
      gitFiles.set("flamingo.rules", plan.rules.bundle.rules);
    } else if (project.rulesSource !== undefined) {
      gitFiles.set("flamingo.rules", project.rulesSource);
    }
    const gitManifest: Record<string, unknown> = {};
    if (plan.rules?.bundle.indexes.length) gitManifest.indexes = plan.rules.bundle.indexes;
    if (plan.rules?.bundle.indexedFields.length) gitManifest.indexedFields = plan.rules.bundle.indexedFields;
    if (plan.rules?.bundle.fullTextFields.length) gitManifest.fullTextFields = plan.rules.bundle.fullTextFields;
    if (plan.rules?.bundle.vectorFields.length) gitManifest.vectorFields = plan.rules.bundle.vectorFields;

    if (wantApis) {
      for (const [id, spec] of Object.entries(project.apis)) {
        gitFiles.set(`apis/${id}.jsonc`, JSON.stringify(spec, null, 2));
      }
    }
    if (wantBindings && Object.keys(project.bindings).length > 0) {
      const bindingsManifest: Record<string, { description: string; source: string }> = {};
      for (const [name, binding] of Object.entries(project.bindings)) {
        const relPath = `bindings/${name.toLowerCase()}.ts`;
        gitFiles.set(relPath, binding.source);
        bindingsManifest[name] = { description: binding.description, source: relPath };
      }
      gitManifest.bindings = bindingsManifest;
    }
    if (Object.keys(gitManifest).length > 0) {
      gitFiles.set("flamingo.jsonc", JSON.stringify(gitManifest, null, 2));
    }
    await pushConfigFilesToGitMain({
      gitUrl: options.gitUrl,
      token: options.token,
      files: gitFiles,
      fetch: options.fetch,
    });
    if (plan.rules?.changed) {
      const refreshed = (await connection.call("rules_inspect", { databaseId, action: "get" })) as ActiveRulesBundle;
      appliedRulesVersion = refreshed.version;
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
