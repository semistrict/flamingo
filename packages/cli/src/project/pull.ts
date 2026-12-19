import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  bindingSourceFile,
  DEFAULT_APIS_DIR,
  DEFAULT_BINDINGS_DIR,
  DEFAULT_PAGES_DIR,
  DEFAULT_RULES_FILENAME,
  isSecretRef,
  PROJECT_MANIFEST_FILENAME,
  type ActiveRulesBundle,
  type DatabaseTemplateInfo,
  type DatabaseTemplateInput,
  type InstalledBinding,
  type InstalledExtensionRecord,
  type PageThemeMode,
  type ProjectBindingSpec,
  type ProjectPageRouteOverride,
  type ProjectPagesConfig,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "../connection.ts";
import { inferMime, listPages, pullPagesDirectory, type PageSummary } from "../pages.ts";
import { canonicalizeRules } from "./normalize.ts";
import type { LiveApiRecord, PullProjectOptions, PullProjectResult } from "./types.ts";

function inferPagesManifestConfig(pages: readonly PageSummary[], pagesDirRel: string): ProjectPagesConfig {
  const htmlPages = pages.filter((p) => p.contentType.toLowerCase().includes("text/html"));
  const indexPage = pages.find((p) => p.route === "/index.html");
  const spa = indexPage?.spaFallback === true;

  // Majority / uniform defaults across HTML pages
  const hideChrome = htmlPages.length > 0 && htmlPages.every((p) => p.hideChrome);
  const themes = new Set<PageThemeMode>(htmlPages.map((p) => p.theme));
  const defaultTheme: PageThemeMode = themes.size === 1 ? [...themes][0]! : "inherit";
  const caches = new Set(pages.map((p) => p.cacheControl ?? "private, no-store"));
  const defaultCache = caches.size === 1 ? [...caches][0]! : "private, no-store";

  const routes: Record<string, ProjectPageRouteOverride> = {};
  for (const p of pages) {
    const html = p.contentType.toLowerCase().includes("text/html");
    const override: ProjectPageRouteOverride = {};
    if (p.title) override.title = p.title;
    if (p.slug) override.slug = p.slug;
    const inferredType = inferMime(p.route === "/" || p.route.endsWith("/") ? "index.html" : p.route).type;
    if (p.contentType && p.contentType !== inferredType) override.contentType = p.contentType;
    const expectedSpa = spa && p.route === "/index.html";
    if (p.spaFallback !== expectedSpa) override.spaFallback = p.spaFallback;
    if (html && p.hideChrome !== hideChrome) override.hideChrome = p.hideChrome;
    if (html && p.theme !== defaultTheme) override.theme = p.theme;
    const pCache = p.cacheControl ?? "private, no-store";
    if (pCache !== defaultCache) override.cacheControl = pCache;
    if (Object.keys(override).length > 0) routes[p.route] = override;
  }

  return {
    dir: pagesDirRel,
    ...(spa ? { spa: true } : {}),
    ...(hideChrome ? { hideChrome: true } : {}),
    ...(defaultTheme !== "inherit" ? { theme: defaultTheme } : {}),
    ...(defaultCache !== "private, no-store" ? { cacheControl: defaultCache } : {}),
    ...(Object.keys(routes).length > 0 ? { routes } : {}),
  };
}

function redactApiSecretsForDisk(api: LiveApiRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (api.name !== undefined) out.name = api.name;
  if (api.description !== undefined) out.description = api.description;
  out.hosts = api.hosts;
  if (api.paths && !(api.paths.length === 1 && api.paths[0] === "/")) out.paths = api.paths;
  if (api.methods && api.methods.length < 6) out.methods = api.methods;

  const auth = api.auth;
  if (auth.type === "none") {
    out.auth = { type: "none" };
  } else if (auth.type === "headers") {
    const redactMap = (m: unknown): Record<string, unknown> => {
      if (!m || typeof m !== "object") return {};
      return Object.fromEntries(
        Object.entries(m as Record<string, unknown>).map(([k, v]) => [k, isSecretRef(v) ? null : v]),
      );
    };
    const headers = redactMap(auth.headers);
    const query = redactMap(auth.query);
    out.auth = {
      type: "headers",
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(Object.keys(query).length > 0 ? { query } : {}),
    };
  } else if (auth.type === "oauth2") {
    const copy: Record<string, unknown> = { ...auth };
    if (isSecretRef(copy.clientSecret)) copy.clientSecret = null;
    out.auth = copy;
  } else {
    out.auth = auth;
  }
  return out;
}

function formatManifestJsonc(manifest: Record<string, unknown>): string {
  const header = [
    "// Flamingo database project manifest (JSONC — comments and trailing commas are supported).",
    "// Sync to a live database with: npx @semistrict/flamingo sync",
    "// Preview changes without writing: npx @semistrict/flamingo diff",
  ].join("\n");
  return `${header}\n${JSON.stringify(manifest, null, 2)}\n`;
}

function formatApiJsonc(id: string, data: Record<string, unknown>): string {
  const header = [
    `// Installed outside API: flamingo:apis/${id}`,
    "// Secret fields set to null preserve the encrypted secret already stored on the database.",
    '// To populate a secret from your environment during `npx @semistrict/flamingo sync`, use: { "$secretEnv": "MY_SECRET_VAR" }',
  ].join("\n");
  return `${header}\n${JSON.stringify(data, null, 2)}\n`;
}

/** Pull a live database's developer-configured state into a Flamingo project directory. */
export async function pullProject(
  connection: FlamingoConnection,
  databaseId: string,
  dir: string,
  options: PullProjectOptions = {},
): Promise<PullProjectResult> {
  const root = resolve(dir);
  const pagesDirRel = options.pagesDir ?? DEFAULT_PAGES_DIR;

  const [overview, rulesBundle, extensionsRes, apisRes, bindingsRes, pagesList, templatesList] = await Promise.all([
    connection.call("org_inspect", { section: "overview" }) as Promise<{ databases: Array<{ id: string; name: string }> }>,
    connection.call("rules_inspect", { databaseId, action: "get" }) as Promise<ActiveRulesBundle>,
    connection.call("extensions_manage", { action: "list", databaseId }) as Promise<{ extensions: InstalledExtensionRecord[] }>,
    connection.call("apis_manage", { databaseId, action: "list" }) as Promise<{ apis: LiveApiRecord[] }>,
    connection.call("bindings_manage", { databaseId, action: "list" }) as Promise<{ bindings: InstalledBinding[] }>,
    listPages(connection, databaseId),
    connection.call("org_inspect", { section: "templates" }) as Promise<DatabaseTemplateInfo[]>,
  ]);

  const dbMeta = overview.databases.find((d) => d.id === databaseId);
  const templateMeta = templatesList.find((t) => t.databaseId === databaseId);

  const manifestObj: Record<string, unknown> = {
    schemaVersion: 1,
    ...(dbMeta?.name ? { name: dbMeta.name } : {}),
    rules: DEFAULT_RULES_FILENAME,
  };

  if (rulesBundle.indexes?.length) manifestObj.indexes = rulesBundle.indexes;
  if (rulesBundle.indexedFields?.length) manifestObj.indexedFields = rulesBundle.indexedFields;
  if (rulesBundle.fullTextFields?.length) manifestObj.fullTextFields = rulesBundle.fullTextFields;
  if (rulesBundle.vectorFields?.length) manifestObj.vectorFields = rulesBundle.vectorFields;
  const dbExts = extensionsRes.extensions
    .filter((e) => e.scope === "database")
    .map((e) => e.sourceUrl ?? e.id);
  if (dbExts.length > 0) manifestObj.extensions = dbExts;
  if (pagesList.length > 0) manifestObj.pages = inferPagesManifestConfig(pagesList, pagesDirRel);
  if (apisRes.apis.length > 0) manifestObj.apis = DEFAULT_APIS_DIR;
  const bindingFiles = bindingsRes.bindings.map((b) => ({ binding: b, source: bindingSourceFile(b.name) }));
  if (bindingFiles.length > 0) {
    manifestObj.bindings = Object.fromEntries(
      bindingFiles.map(({ binding, source }) => [binding.name, { description: binding.description, source } satisfies ProjectBindingSpec]),
    );
  }
  if (templateMeta) {
    manifestObj.template = {
      title: templateMeta.title,
      ...(templateMeta.description ? { description: templateMeta.description } : {}),
    } satisfies DatabaseTemplateInput;
  }

  const manifestPath = join(root, PROJECT_MANIFEST_FILENAME);
  const rulesPath = join(root, DEFAULT_RULES_FILENAME);
  const pagesAbs = pagesList.length > 0 ? join(root, pagesDirRel) : undefined;
  const apisAbs = apisRes.apis.length > 0 ? join(root, DEFAULT_APIS_DIR) : undefined;
  const apisPulled = apisRes.apis.map((a) => a.id).sort();
  const bindingsAbs = bindingFiles.length > 0 ? join(root, DEFAULT_BINDINGS_DIR) : undefined;

  let pagesPulled = 0;
  let pagesRemoved = 0;

  if (!options.dryRun) {
    await mkdir(root, { recursive: true });
    await writeFile(manifestPath, formatManifestJsonc(manifestObj), "utf8");
    const formattedRules = `${canonicalizeRules(rulesBundle.rules)}\n`;
    await writeFile(rulesPath, formattedRules, "utf8");

    if (apisAbs) {
      await mkdir(apisAbs, { recursive: true });
      for (const api of apisRes.apis) {
        const redacted = redactApiSecretsForDisk(api);
        await writeFile(join(apisAbs, `${api.id}.jsonc`), formatApiJsonc(api.id, redacted), "utf8");
      }
    }

    if (bindingsAbs) {
      await mkdir(bindingsAbs, { recursive: true });
      for (const { binding, source } of bindingFiles) await writeFile(join(root, source), binding.source, "utf8");
    }
  }

  if (pagesAbs) {
    const pullRes = await pullPagesDirectory(connection, databaseId, pagesAbs, {
      clean: options.clean,
      dryRun: options.dryRun,
      fetch: options.fetch,
    });
    pagesPulled = pullRes.pulled;
    pagesRemoved = pullRes.removed;
  }

  return {
    projectDir: root,
    manifestPath,
    rulesPath,
    ...(pagesAbs ? { pagesDir: pagesAbs } : {}),
    pagesPulled,
    pagesRemoved,
    ...(apisAbs ? { apisDir: apisAbs } : {}),
    apisPulled,
    ...(bindingsAbs ? { bindingsDir: bindingsAbs } : {}),
    bindingsPulled: bindingFiles.map((f) => f.binding.name),
    ...(options.dryRun ? { dryRun: true } : {}),
  };
}
