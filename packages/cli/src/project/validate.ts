import { prepareRulesBundle } from "@flamingo/core";
import { FlamingoError } from "@flamingo/protocol";
import { collectSiteFiles } from "../git-deploy.ts";
import { loadProject, loadSeedDocuments } from "./load.ts";
import type { OfflineProjectValidationResult } from "./types.ts";

/**
 * Validate a project directory completely offline (manifest, rules + indexes, APIs, bindings,
 * static pages, and seed document paths/IDs) before creating a database or during `deploy --dry-run`.
 */
export async function validateProjectOffline(
  dir: string,
  options: {
    seed?: boolean;
    wouldCreateDatabase?: boolean;
  } = {},
): Promise<OfflineProjectValidationResult> {
  const project = await loadProject(dir);
  const { manifest } = project;

  let rulesOut: OfflineProjectValidationResult["rules"];
  if (project.rulesSource !== undefined) {
    const prepared = prepareRulesBundle({
      rules: project.rulesSource,
      indexes: manifest.indexes ?? [],
      indexedFields: manifest.indexedFields ?? [],
      fullTextFields: manifest.fullTextFields ?? [],
      vectorFields: manifest.vectorFields ?? [],
    });
    if (!prepared.ok) {
      const msg = prepared.diagnostics
        .map((d) => (d.line ? `line ${d.line}:${d.column ?? 1}: ${d.message}` : d.message))
        .join("; ");
      throw new FlamingoError("INVALID_RULES", `Rules failed to compile: ${msg}`, {
        details: { diagnostics: prepared.diagnostics },
      });
    }
    rulesOut = { valid: true, indexesCount: prepared.bundle.indexes.length };
  }

  const apiIds = Object.keys(project.apis).sort();
  const apisOut: OfflineProjectValidationResult["apis"] =
    apiIds.length > 0 || manifest.apis !== undefined || project.apisDir !== undefined
      ? { count: apiIds.length, ids: apiIds }
      : undefined;

  const bindingNames = Object.keys(project.bindings).sort();
  const bindingsOut: OfflineProjectValidationResult["bindings"] =
    manifest.bindings !== undefined ? { count: bindingNames.length, names: bindingNames } : undefined;

  let pagesOut: OfflineProjectValidationResult["pages"];
  if (project.pagesDir) {
    const files = await collectSiteFiles(project.pagesDir, manifest.pages?.ignore ?? []);
    pagesOut = { count: files.length, routes: files.map((f) => f.route) };
  }

  let seedOut: OfflineProjectValidationResult["seed"];
  const wantSeed = options.seed === true || (options.seed === undefined && project.seedPath !== undefined);
  if (wantSeed) {
    if (!project.seedPath) {
      throw new FlamingoError(
        "NOT_FOUND",
        `--seed was passed but no seed file (seed.jsonc / seed.json) was found in '${project.dir}'.`,
      );
    }
    const docs = await loadSeedDocuments(project.seedPath);
    seedOut = { total: docs.length };
  }

  const hasChanges = Boolean(
    rulesOut ||
      (apisOut && apisOut.count > 0) ||
      (bindingsOut && bindingsOut.count > 0) ||
      (pagesOut && pagesOut.count > 0) ||
      (seedOut && seedOut.total > 0),
  );

  return {
    projectDir: project.dir,
    manifestPath: project.manifestPath,
    databaseId: null,
    dryRun: true,
    offline: true,
    valid: true,
    hasChanges,
    ...(options.wouldCreateDatabase ? { wouldCreateDatabase: true } : {}),
    ...(rulesOut ? { rules: rulesOut } : {}),
    ...(apisOut ? { apis: apisOut } : {}),
    ...(bindingsOut ? { bindings: bindingsOut } : {}),
    ...(pagesOut ? { pages: pagesOut } : {}),
    ...(seedOut ? { seed: seedOut } : {}),
  };
}
