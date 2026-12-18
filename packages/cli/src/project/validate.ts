import { formatHtmlLintSummary, isHtmlPage, lintPageHtml, prepareRulesBundle } from "@flamingo/core";
import { FlamingoError } from "@flamingo/protocol";
import { collectSiteFiles } from "../pages.ts";
import { loadProject, loadSeedDocuments } from "./load.ts";
import { resolveApiForInstall } from "./normalize.ts";
import {
  resolveActiveSections,
  sectionEnabled,
  type OfflineProjectValidationResult,
  type SyncSection,
} from "./types.ts";

/**
 * Validate a project directory completely offline (manifest, rules + indexes, APIs, bindings, HTML
 * pages, and seed document paths/IDs) before creating a database or during `sync --dry-run` with no DB.
 */
export async function validateProjectOffline(
  dir: string,
  options: {
    seed?: boolean;
    ignoreHtmlErrors?: boolean;
    only?: readonly SyncSection[];
    env?: Record<string, string | undefined>;
    wouldCreateDatabase?: boolean;
  } = {},
): Promise<OfflineProjectValidationResult> {
  const project = await loadProject(dir);
  const { manifest } = project;
  const env = options.env ?? process.env;

  const { wantRules, wantExtensions, wantApis, wantBindings, wantPages, wantTemplate } = resolveActiveSections(
    project,
    options.only,
  );
  const wantSeed =
    sectionEnabled(options.only, "seed") &&
    (options.seed === true || (options.seed === undefined && project.seedPath !== undefined));

  let rulesOut: OfflineProjectValidationResult["rules"];
  if (wantRules && project.rulesSource !== undefined) {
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

  let apisOut: OfflineProjectValidationResult["apis"];
  if (wantApis) {
    const ids = Object.keys(project.apis).sort();
    const unsetSecrets: string[] = [];
    for (const id of ids) {
      const resolved = resolveApiForInstall(id, project.apis[id]!, undefined, env);
      unsetSecrets.push(...resolved.unsetSecrets);
    }
    apisOut = { count: ids.length, ids, unsetSecrets };
  }

  // loadProject already read and checked every binding; whether its module loads is the server's call.
  const bindingsOut: OfflineProjectValidationResult["bindings"] = wantBindings
    ? { count: Object.keys(project.bindings).length, names: Object.keys(project.bindings).sort() }
    : undefined;

  let pagesOut: OfflineProjectValidationResult["pages"];
  if (wantPages && project.pagesDir) {
    const files = await collectSiteFiles(project.pagesDir, manifest.pages?.ignore ?? []);
    const ignoreHtml = options.ignoreHtmlErrors === true || manifest.pages?.lint === false;
    const decoder = new TextDecoder();
    if (!ignoreHtml) {
      for (const file of files) {
        const override = manifest.pages?.routes?.[file.route];
        const contentType = override?.contentType ?? file.contentType;
        if (isHtmlPage({ contentType, route: file.route })) {
          const lint = lintPageHtml(decoder.decode(file.bytes));
          if (!lint.valid) {
            throw new FlamingoError(
              "INVALID_QUERY",
              `HTML validation failed:\n${formatHtmlLintSummary(lint.errors, file.route)}`,
              {
                details: { route: file.route, errors: lint.errors, warnings: lint.warnings },
                hint: "Fix the HTML lint errors above, or pass --no-lint to override.",
              },
            );
          }
        }
      }
    }
    pagesOut = { count: files.length, routes: files.map((f) => f.route) };
  }

  let seedOut: OfflineProjectValidationResult["seed"];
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
      (wantExtensions && (manifest.extensions?.length ?? 0) > 0) ||
      (apisOut && apisOut.count > 0) ||
      (bindingsOut && bindingsOut.count > 0) ||
      (pagesOut && pagesOut.count > 0) ||
      wantTemplate ||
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
    ...(wantExtensions ? { extensions: { count: manifest.extensions?.length ?? 0, items: manifest.extensions ?? [] } } : {}),
    ...(apisOut ? { apis: apisOut } : {}),
    ...(bindingsOut ? { bindings: bindingsOut } : {}),
    ...(pagesOut ? { pages: pagesOut } : {}),
    ...(wantTemplate ? { template: { configured: manifest.template !== null } } : {}),
    ...(seedOut ? { seed: seedOut } : {}),
  };
}
