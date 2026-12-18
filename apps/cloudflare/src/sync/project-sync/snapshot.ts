import type { VirtualFile } from "@flamingo/core/ssh";
import {
  bindingSourceFile,
  DEFAULT_APIS_DIR,
  DEFAULT_PAGES_DIR,
  DEFAULT_RULES_FILENAME,
  PROJECT_MANIFEST_FILENAME,
  type AuthContext,
  type DatabaseTemplateInput,
  type InstalledBinding,
  type InstalledExtensionRecord,
  type ProjectBindingSpec,
} from "@flamingo/protocol";
import { buildFlamingoBackend } from "../../backend.ts";
import type { Env } from "../../env.ts";
import type { SyncScope } from "../token.ts";
import { redactApiSecretsForDisk } from "./apis-plan.ts";
import {
  asExpandedAsset,
  canonicalizeRules,
  isoToUnixSec,
  listAllPageRecords,
  readAssetBytes,
  utf8,
  type LiveApiRecord,
} from "./helpers.ts";
import { inferPagesManifestConfig } from "./pages-plan.ts";

/**
 * Snapshot a live Flamingo database into a `VirtualFile[]` matching the `flamingo pull` layout:
 * `flamingo.jsonc`, `flamingo.rules`, `pages/**`, `apis/*.jsonc`, `bindings/*.ts`.
 */
export async function loadDatabaseVirtualFilesSnapshot(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  scope: SyncScope,
): Promise<VirtualFile[]> {
  const origin = env.PUBLIC_ORIGIN ?? "https://flamingo.semistrict.com";
  const backend = buildFlamingoBackend(env, origin, "mcp");
  const nowSec = Math.floor(Date.now() / 1000);
  const files: VirtualFile[] = [];

  const pageRecords = await listAllPageRecords(backend, auth, databaseId);

  // Materialize every page in `flamingo:pages` under `pages/<route>`
  for (const rec of pageRecords) {
    const route = typeof rec.data.route === "string" ? rec.data.route : null;
    if (!route || !route.startsWith("/")) continue;
    const rel = route.replace(/^\/+/, "");
    if (!rel) continue;
    const mtimeSec = isoToUnixSec(rec.updatedAt, nowSec);

    if (typeof rec.data.body === "string") {
      files.push({
        path: `${DEFAULT_PAGES_DIR}/${rel}`,
        bytes: utf8(rec.data.body),
        mtimeSec,
        mode: 0o100644,
      });
    } else {
      const asset = asExpandedAsset(rec.data.asset);
      if (asset) {
        const bytes = await readAssetBytes(env, auth.orgId, databaseId, asset.$asset);
        if (bytes) {
          files.push({
            path: `${DEFAULT_PAGES_DIR}/${rel}`,
            bytes,
            mtimeSec,
            mode: 0o100644,
          });
        }
      }
    }
  }

  if (scope === "pages") {
    return files;
  }

  const [overview, rulesBundle, extensionsRes, apisRes, bindingsRes, templatesList] = await Promise.all([
    backend.orgOverview(auth),
    backend.rulesGet(auth, { databaseId }),
    backend.extensionsList(auth, { databaseId }),
    backend.apisList(auth, { databaseId }) as Promise<{ apis: LiveApiRecord[] }>,
    backend.bindingsList(auth, { databaseId }),
    backend.templatesList(auth),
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
    .filter((e: InstalledExtensionRecord) => e.scope === "database")
    .map((e: InstalledExtensionRecord) => e.sourceUrl ?? e.id);
  if (dbExts.length > 0) manifestObj.extensions = dbExts;
  if (pageRecords.length > 0) manifestObj.pages = inferPagesManifestConfig(pageRecords, DEFAULT_PAGES_DIR);
  if (apisRes.apis.length > 0) manifestObj.apis = DEFAULT_APIS_DIR;

  const bindingFiles = bindingsRes.bindings.map((b: InstalledBinding) => ({
    binding: b,
    source: bindingSourceFile(b.name),
  }));
  if (bindingFiles.length > 0) {
    manifestObj.bindings = Object.fromEntries(
      bindingFiles.map(({ binding, source }) => [
        binding.name,
        { description: binding.description, source } satisfies ProjectBindingSpec,
      ]),
    );
  }
  if (templateMeta) {
    manifestObj.template = {
      title: templateMeta.title,
      ...(templateMeta.description ? { description: templateMeta.description } : {}),
    } satisfies DatabaseTemplateInput;
  }

  const manifestHeader = [
    "// Flamingo database project manifest (JSONC — comments and trailing commas are supported).",
    "// Synced via Flamingo SSH/rsync/scp or `npx @semistrict/flamingo sync`.",
  ].join("\n");
  files.push({
    path: PROJECT_MANIFEST_FILENAME,
    bytes: utf8(`${manifestHeader}\n${JSON.stringify(manifestObj, null, 2)}\n`),
    mtimeSec: nowSec,
    mode: 0o100644,
  });

  files.push({
    path: DEFAULT_RULES_FILENAME,
    bytes: utf8(`${canonicalizeRules(rulesBundle.rules)}\n`),
    mtimeSec: nowSec,
    mode: 0o100644,
  });

  for (const api of apisRes.apis) {
    const redacted = redactApiSecretsForDisk(api);
    const header = [
      `// Installed outside API: flamingo:apis/${api.id}`,
      "// Secret fields set to null preserve the encrypted secret already stored on the database.",
    ].join("\n");
    files.push({
      path: `${DEFAULT_APIS_DIR}/${api.id}.jsonc`,
      bytes: utf8(`${header}\n${JSON.stringify(redacted, null, 2)}\n`),
      mtimeSec: nowSec,
      mode: 0o100644,
    });
  }

  for (const { binding, source } of bindingFiles) {
    files.push({
      path: source,
      bytes: utf8(binding.source),
      mtimeSec: isoToUnixSec(binding.updatedAt, nowSec),
      mode: 0o100644,
    });
  }

  return files;
}
