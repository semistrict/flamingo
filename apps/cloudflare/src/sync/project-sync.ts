import type { SyncCommitOptions, SyncCommitReport, VirtualFile } from "@flamingo/core/ssh";
import {
  DatabaseProjectManifestSchema,
  DEFAULT_APIS_DIR,
  DEFAULT_BINDINGS_DIR,
  DEFAULT_PAGES_DIR,
  DEFAULT_RULES_FILENAME,
  FlamingoError,
  parseJsonc,
  PROJECT_MANIFEST_FILENAME,
  type AuthContext,
  type DatabaseProjectManifest,
} from "@flamingo/protocol";
import { buildFlamingoBackend } from "../backend.ts";
import type { Env } from "../env.ts";
import type { SyncScope } from "./token.ts";
import { planApisSync } from "./project-sync/apis-plan.ts";
import { decodeUtf8, listAllPageRecords, type LiveApiRecord } from "./project-sync/helpers.ts";
import { applyPagesSync, planPagesSync } from "./project-sync/pages-plan.ts";
import {
  planBindingsSync,
  planExtensionsSync,
  planRulesSync,
  planTemplateSync,
} from "./project-sync/sections-plan.ts";
import { loadDatabaseVirtualFilesSnapshot } from "./project-sync/snapshot.ts";

/**
 * Snapshot a live Flamingo database into a `VirtualFile[]` matching the `flamingo pull` layout:
 * `flamingo.jsonc`, `flamingo.rules`, `pages/**`, `apis/*.jsonc`, `bindings/*.ts`.
 */
export async function loadDatabaseVirtualFiles(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  scope: SyncScope,
): Promise<VirtualFile[]> {
  return loadDatabaseVirtualFilesSnapshot(env, auth, databaseId, scope);
}

/**
 * Validate, checkpoint, diff, and apply changes uploaded via rsync/SFTP/SCP to `DatabaseDO`.
 * Rejects invalid manifests, Security Rules, bindings, APIs, or HTML before mutating anything.
 */
export async function commitVirtualProjectSync(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  scope: SyncScope,
  opts: SyncCommitOptions,
): Promise<SyncCommitReport> {
  const origin = env.PUBLIC_ORIGIN ?? "https://flamingo.semistrict.com";
  const backend = buildFlamingoBackend(env, origin, "mcp");

  const pagesOnly =
    scope === "pages" ||
    opts.targetPrefix === DEFAULT_PAGES_DIR ||
    opts.targetPrefix.startsWith(`${DEFAULT_PAGES_DIR}/`);

  const touched = new Set<string>([...opts.writtenPaths, ...opts.deletedPaths]);
  const touchedPath = (p: string): boolean => touched.has(p);
  const touchedPrefix = (prefix: string): boolean => {
    const slash = `${prefix}/`;
    for (const p of touched) {
      if (p === prefix || p.startsWith(slash)) return true;
    }
    return false;
  };

  // 1. Parse manifest if present in project scope
  let manifest: DatabaseProjectManifest | null = null;
  let manifestName = PROJECT_MANIFEST_FILENAME;
  if (!pagesOnly) {
    const rawManifestFile = opts.files.get("flamingo.jsonc") ?? opts.files.get("flamingo.json");
    if (rawManifestFile) {
      manifestName = rawManifestFile.path;
      let raw: unknown;
      try {
        raw = parseJsonc(decodeUtf8(rawManifestFile.bytes), manifestName);
      } catch (err) {
        throw new FlamingoError("INVALID_QUERY", err instanceof Error ? err.message : String(err));
      }
      const parsed = DatabaseProjectManifestSchema.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        throw new FlamingoError("INVALID_QUERY", `Invalid ${manifestName}: ${issues}`);
      }
      manifest = parsed.data;
    }
  }

  const manifestTouched = !pagesOnly && (touchedPath("flamingo.jsonc") || touchedPath("flamingo.json"));
  const rulesRel = (manifest?.rules ?? DEFAULT_RULES_FILENAME).replace(/^\/+/, "");
  const pagesDirRel = (manifest?.pages?.dir ?? DEFAULT_PAGES_DIR).replace(/^\/+|\/+$/g, "");
  const apisDirRel = (typeof manifest?.apis === "string" ? manifest.apis : DEFAULT_APIS_DIR).replace(/^\/+|\/+$/g, "");

  const wantRules = !pagesOnly && (manifestTouched || touchedPath(rulesRel));
  const wantExtensions = !pagesOnly && manifestTouched && manifest?.extensions !== undefined;
  const wantApis =
    !pagesOnly &&
    (touchedPrefix(apisDirRel) || (manifestTouched && manifest?.apis !== undefined));
  const wantBindings =
    !pagesOnly &&
    (touchedPrefix(DEFAULT_BINDINGS_DIR) ||
      (manifestTouched && manifest?.bindings !== undefined) ||
      Object.values(manifest?.bindings ?? {}).some((b) => touchedPath(b.source.replace(/^\/+/, ""))));
  const wantPages = pagesOnly || touchedPrefix(pagesDirRel) || (manifestTouched && manifest?.pages !== undefined);
  const wantTemplate = !pagesOnly && manifestTouched && manifest?.template !== undefined;

  // 2. Fetch live state in parallel for every affected section
  const [liveRules, liveExtensionsRes, liveApisRes, liveBindingsRes, livePages, liveTemplates] = await Promise.all([
    wantRules ? backend.rulesGet(auth, { databaseId }) : Promise.resolve(null),
    wantExtensions ? backend.extensionsList(auth, { databaseId }) : Promise.resolve(null),
    wantApis ? (backend.apisList(auth, { databaseId }) as Promise<{ apis: LiveApiRecord[] }>) : Promise.resolve(null),
    wantBindings ? backend.bindingsList(auth, { databaseId }) : Promise.resolve(null),
    wantPages ? listAllPageRecords(backend, auth, databaseId) : Promise.resolve(null),
    wantTemplate ? backend.templatesList(auth) : Promise.resolve(null),
  ]);

  const summaryParts: string[] = [];

  const rulesPlan =
    wantRules && liveRules
      ? await planRulesSync(backend, auth, databaseId, opts, manifest, rulesRel, liveRules)
      : null;
  if (rulesPlan?.summary) summaryParts.push(rulesPlan.summary);

  const extensionsPlan =
    wantExtensions && liveExtensionsRes && manifest?.extensions
      ? planExtensionsSync(opts, manifest.extensions, liveExtensionsRes.extensions)
      : null;
  if (extensionsPlan?.summary) summaryParts.push(extensionsPlan.summary);

  const apisPlan =
    wantApis && liveApisRes
      ? planApisSync(opts, manifest, apisDirRel, liveApisRes.apis)
      : null;
  if (apisPlan?.summary) summaryParts.push(apisPlan.summary);

  const bindingsPlan =
    wantBindings && liveBindingsRes
      ? planBindingsSync(opts, manifest, liveBindingsRes.bindings)
      : null;
  if (bindingsPlan?.summary) summaryParts.push(bindingsPlan.summary);

  const pagesPlan =
    wantPages && livePages
      ? await planPagesSync(opts, manifest, pagesDirRel, livePages)
      : null;
  if (pagesPlan?.summary) summaryParts.push(pagesPlan.summary);

  const templatePlan =
    wantTemplate && liveTemplates && manifest
      ? planTemplateSync(databaseId, manifest, liveTemplates)
      : null;
  if (templatePlan?.summary) summaryParts.push(templatePlan.summary);

  if (summaryParts.length === 0) {
    return { changed: false, summary: `Flamingo ${opts.dryRun ? "dry-run" : "sync"}: already up to date (no changes).` };
  }

  if (opts.dryRun) {
    return {
      changed: true,
      summary: `Flamingo dry-run (${databaseId}): would apply ${summaryParts.join("; ")}.`,
    };
  }

  // 3. Automatic safety checkpoint before mutating
  const checkpoint = await backend.databaseCheckpoint(auth, {
    databaseId,
    label: `sync (${opts.protocol})`,
  });

  // 4. Apply changes in safe dependency order
  if (rulesPlan?.rulesChanged && rulesPlan.desiredRulesBundle) {
    await backend.rulesApply(auth, { databaseId, bundle: rulesPlan.desiredRulesBundle });
  }

  if (extensionsPlan) {
    for (const source of extensionsPlan.extensionsToInstall) {
      await backend.extensionsInstall(auth, { databaseId, scope: "database", source });
    }
    for (const extensionId of extensionsPlan.extensionsToRemove) {
      await backend.extensionsRemove(auth, { databaseId, scope: "database", extensionId });
    }
  }

  if (apisPlan) {
    for (const item of apisPlan.apisToInstall) {
      await backend.apisInstall(auth, { databaseId, id: item.id, api: item.api });
    }
    for (const id of apisPlan.apisToRemove) {
      await backend.apisRemove(auth, { databaseId, id });
    }
  }

  if (bindingsPlan) {
    for (const item of bindingsPlan.bindingsToInstall) {
      await backend.bindingsInstall(auth, { databaseId, name: item.name, binding: item.binding });
    }
    for (const name of bindingsPlan.bindingsToRemove) {
      await backend.bindingsRemove(auth, { databaseId, name });
    }
  }

  if (pagesPlan) {
    await applyPagesSync(env, backend, auth, databaseId, manifest, livePages, pagesPlan);
  }

  if (templatePlan?.templateChanged && manifest) {
    await backend.databaseTemplateSet(auth, {
      databaseId,
      template: manifest.template ?? null,
    });
  }

  return {
    changed: true,
    summary: `Flamingo synced ${databaseId} (checkpoint ${checkpoint.checkpointId}): ${summaryParts.join("; ")}.`,
  };
}
