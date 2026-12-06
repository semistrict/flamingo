import {
  doNames,
  extensionCollectionFor,
  ExtensionManifestSchema,
  FlamingoError,
  MAX_EXTENSION_FILES,
  MAX_EXTENSION_TARBALL_BYTES,
  type AuthContext,
  type ExtensionManifest,
  type FeaturedExtensionEntry,
  type InstalledExtensionRecord,
} from "@flamingo/protocol";
import { compileExtensionRules, sha256Hex, unpackTarGz, type TarEntry } from "@flamingo/core";
import type { Env } from "./env.ts";
import { assertDatabaseDeveloper } from "./templates.ts";

const dec = new TextDecoder();

/** R2 key prefix for content-addressed unpacked extension artifacts (`extensions/<sha256>/...`). */
export function extensionR2Prefix(sha256: string): string {
  return `extensions/${sha256}`;
}

export function parseFeaturedExtensions(env: Env): FeaturedExtensionEntry[] {
  const raw = env.FEATURED_EXTENSIONS?.trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: FeaturedExtensionEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.slug === "string" &&
        typeof obj.id === "string" &&
        typeof obj.name === "string" &&
        typeof obj.url === "string"
      ) {
        out.push({
          slug: obj.slug.trim(),
          id: obj.id.trim(),
          name: obj.name.trim(),
          description: typeof obj.description === "string" ? obj.description : "",
          url: obj.url.trim(),
          ...(typeof obj.sha256 === "string" && obj.sha256.trim() ? { sha256: obj.sha256.trim() } : {}),
          ...(obj.default === true ? { default: true } : {}),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface ValidatedExtensionBundle {
  sha256: string;
  manifest: ExtensionManifest;
  rules: string | null;
  agentGuide: string | null;
  distFiles: Array<{ relPath: string; bytes: Uint8Array; contentType: string }>;
  rawTarball: Uint8Array;
}

export function guessExtensionContentType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".md") || lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

/**
 * Unpack, validate, and hash a `.tar.gz` extension artifact.
 * Enforces manifest schema, dist entrypoint presence, and strictly-scoped `ext:<id>` Security Rules.
 */
export async function validateExtensionTarball(
  tarball: Uint8Array,
  expectedSha256?: string,
): Promise<ValidatedExtensionBundle> {
  if (tarball.byteLength === 0) {
    throw new FlamingoError("INVALID_QUERY", "Extension artifact tarball is empty.");
  }
  if (tarball.byteLength > MAX_EXTENSION_TARBALL_BYTES) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Extension tarball exceeds maximum size of ${MAX_EXTENSION_TARBALL_BYTES} bytes.`,
    );
  }

  const sha256 = await sha256Hex(tarball);
  if (expectedSha256 && sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Extension tarball SHA-256 mismatch: expected ${expectedSha256}, got ${sha256}.`,
      { details: { expectedSha256, actualSha256: sha256 } },
    );
  }

  let entries: TarEntry[];
  try {
    entries = await unpackTarGz(tarball, {
      maxFiles: MAX_EXTENSION_FILES,
      maxTotalBytes: MAX_EXTENSION_TARBALL_BYTES * 2,
    });
  } catch (err) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Failed to unpack extension .tar.gz archive: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const byPath = new Map(entries.map((e) => [e.path, e.bytes]));
  const manifestBytes = byPath.get("manifest.json");
  if (!manifestBytes) {
    throw new FlamingoError(
      "INVALID_QUERY",
      "Extension archive is missing required 'manifest.json' at the archive root.",
    );
  }

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(dec.decode(manifestBytes));
  } catch {
    throw new FlamingoError("INVALID_QUERY", "Extension 'manifest.json' is not valid JSON.");
  }

  const parsedManifest = ExtensionManifestSchema.safeParse(rawManifest);
  if (!parsedManifest.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid extension manifest.json: ${parsedManifest.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  const manifest = parsedManifest.data;

  // Validate declared rules file (if present) strictly stays within `ext:<id>`
  const rulesPath = manifest.rulesFile ?? "rules.flg";
  const rulesBytes = byPath.get(rulesPath);
  if (manifest.rulesFile && !rulesBytes) {
    throw new FlamingoError("INVALID_QUERY", `Declared rulesFile '${manifest.rulesFile}' not found in archive.`);
  }
  let rules: string | null = null;
  if (rulesBytes) {
    const rawRules = dec.decode(rulesBytes).trim();
    if (rawRules) {
      rules = compileExtensionRules(manifest.id, rawRules).normalizedSource;
    }
  }

  const guidePath = manifest.agentGuideFile ?? "agent-guide.md";
  const guideBytes = byPath.get(guidePath);
  if (manifest.agentGuideFile && !guideBytes) {
    throw new FlamingoError("INVALID_QUERY", `Declared agentGuideFile '${manifest.agentGuideFile}' not found in archive.`);
  }
  const agentGuide = guideBytes ? dec.decode(guideBytes).trim() || null : null;

  const distFiles: Array<{ relPath: string; bytes: Uint8Array; contentType: string }> = [];
  for (const [path, bytes] of byPath.entries()) {
    if (path.startsWith("dist/")) {
      const relPath = path.slice("dist/".length);
      if (relPath) {
        distFiles.push({ relPath, bytes, contentType: guessExtensionContentType(relPath) });
      }
    }
  }
  const distSet = new Set(distFiles.map((f) => f.relPath));

  if (manifest.surfaces.sidebar && !distSet.has(manifest.surfaces.sidebar.entry)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Extension sidebar entry 'dist/${manifest.surfaces.sidebar.entry}' not found in archive.`,
    );
  }
  if (manifest.surfaces.popover && !distSet.has(manifest.surfaces.popover.entry)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Extension popover entry 'dist/${manifest.surfaces.popover.entry}' not found in archive.`,
    );
  }

  return { sha256, manifest, rules, agentGuide, distFiles, rawTarball: tarball };
}

/** Upload unpacked extension files + raw tarball into R2 under `extensions/<sha256>/...` (idempotent). */
export async function storeExtensionBundleInR2(env: Env, bundle: ValidatedExtensionBundle): Promise<void> {
  const prefix = extensionR2Prefix(bundle.sha256);
  // Fast path: if manifest.json for this exact content hash already exists in R2, skip re-uploading.
  const existing = await env.ASSETS_BUCKET.head(`${prefix}/manifest.json`);
  if (existing) return;

  const writes: Promise<unknown>[] = [
    env.ASSETS_BUCKET.put(`${prefix}/bundle.tar.gz`, bundle.rawTarball, {
      httpMetadata: { contentType: "application/gzip" },
    }),
  ];
  for (const file of bundle.distFiles) {
    writes.push(
      env.ASSETS_BUCKET.put(`${prefix}/dist/${file.relPath}`, file.bytes, {
        httpMetadata: { contentType: file.contentType },
      }),
    );
  }
  if (bundle.rules) {
    writes.push(
      env.ASSETS_BUCKET.put(`${prefix}/rules.flg`, bundle.rules, {
        httpMetadata: { contentType: "text/plain; charset=utf-8" },
      }),
    );
  }
  if (bundle.agentGuide) {
    writes.push(
      env.ASSETS_BUCKET.put(`${prefix}/agent-guide.md`, bundle.agentGuide, {
        httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      }),
    );
  }
  await Promise.all(writes);
  // Write manifest last as the commit marker.
  await env.ASSETS_BUCKET.put(`${prefix}/manifest.json`, JSON.stringify(bundle.manifest), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

function assertOrgAdmin(auth: AuthContext): void {
  if (auth.principalType === "service") return;
  if (auth.member?.roles.includes("admin")) return;
  throw new FlamingoError("FORBIDDEN_SCOPE", "Org-wide extensions require the organization 'admin' role.");
}

export async function installExtensionFromTarball(
  env: Env,
  auth: AuthContext,
  opts: {
    scope: "database" | "org";
    databaseId?: string;
    tarball: Uint8Array;
    sourceUrl?: string | null;
    expectedSha256?: string;
  },
): Promise<InstalledExtensionRecord> {
  if (opts.scope === "org") {
    assertOrgAdmin(auth);
  } else {
    if (!opts.databaseId) {
      throw new FlamingoError("INVALID_QUERY", "databaseId is required when installing a database extension.");
    }
    await assertDatabaseDeveloper(env, auth, opts.databaseId);
  }

  const bundle = await validateExtensionTarball(opts.tarball, opts.expectedSha256);
  await storeExtensionBundleInR2(env, bundle);

  const record: InstalledExtensionRecord = {
    id: bundle.manifest.id,
    name: bundle.manifest.name,
    version: bundle.manifest.version,
    description: bundle.manifest.description ?? null,
    sha256: bundle.sha256,
    namespace: extensionCollectionFor(bundle.manifest.id),
    scope: opts.scope,
    sourceUrl: opts.sourceUrl ?? null,
    manifest: bundle.manifest,
    rules: bundle.rules,
    agentGuide: bundle.agentGuide,
    installedAt: new Date().toISOString(),
    installedBy: auth.uid,
  };

  if (opts.scope === "org") {
    await env.ORG_DO.getByName(doNames.org(auth.tenantId)).installExtension(record);
  } else {
    await env.DATABASE_DO.getByName(doNames.database(auth.tenantId, opts.databaseId!)).installExtension(
      auth,
      record,
    );
  }
  return record;
}

/**
 * Install an extension from either a featured catalog slug (from `FEATURED_EXTENSIONS`)
 * or a direct `https://` release tarball URL (e.g. a GitHub Release `.tar.gz`).
 */
export async function installExtensionFromSource(
  env: Env,
  auth: AuthContext,
  opts: {
    scope: "database" | "org";
    databaseId?: string;
    source: string;
    expectedSha256?: string;
  },
): Promise<InstalledExtensionRecord> {
  const trimmed = opts.source.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide an extension slug or https:// .tar.gz release URL.");
  }

  let fetchUrl = trimmed;
  let expectedSha256 = opts.expectedSha256;
  if (!/^https?:\/\//i.test(trimmed)) {
    const featured = parseFeaturedExtensions(env).find((e) => e.slug === trimmed || e.id === trimmed);
    if (!featured) {
      throw new FlamingoError(
        "NOT_FOUND",
        `Unknown extension '${trimmed}'. Pass an https:// release tarball URL, upload a local extension with 'flamingo extensions install ./path', or choose a featured extension.`,
        { details: { source: trimmed } },
      );
    }
    fetchUrl = featured.url;
    expectedSha256 = expectedSha256 ?? featured.sha256;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(fetchUrl);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `Invalid extension source URL: '${fetchUrl}'.`);
  }
  if (parsedUrl.protocol !== "https:") {
    throw new FlamingoError("INVALID_QUERY", "Extension release URLs must use https://.");
  }

  const res = await fetch(parsedUrl.toString(), {
    headers: { Accept: "application/octet-stream, application/gzip, */*", "User-Agent": "Flamingo-Extensions/1.0" },
    redirect: "follow",
  });
  if (!res.ok) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Failed to download extension artifact from '${parsedUrl.toString()}' (HTTP ${res.status}).`,
    );
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return installExtensionFromTarball(env, auth, {
    scope: opts.scope,
    databaseId: opts.databaseId,
    tarball: bytes,
    sourceUrl: parsedUrl.toString(),
    expectedSha256,
  });
}

async function loadCachedExtensionRecordFromR2(
  env: Env,
  entry: FeaturedExtensionEntry,
): Promise<InstalledExtensionRecord | null> {
  if (!entry.sha256) return null;
  const prefix = extensionR2Prefix(entry.sha256);
  const manifestObj = await env.ASSETS_BUCKET.get(`${prefix}/manifest.json`);
  if (!manifestObj) return null;
  const manifestRaw = JSON.parse(await manifestObj.text()) as unknown;
  const manifestParsed = ExtensionManifestSchema.safeParse(manifestRaw);
  if (!manifestParsed.success) return null;
  const [rulesObj, guideObj] = await Promise.all([
    env.ASSETS_BUCKET.get(`${prefix}/rules.flg`),
    env.ASSETS_BUCKET.get(`${prefix}/agent-guide.md`),
  ]);
  const rules = rulesObj ? await rulesObj.text() : null;
  const agentGuide = guideObj ? await guideObj.text() : null;
  return {
    id: manifestParsed.data.id,
    name: manifestParsed.data.name,
    version: manifestParsed.data.version,
    description: manifestParsed.data.description ?? null,
    sha256: entry.sha256,
    namespace: extensionCollectionFor(manifestParsed.data.id),
    scope: "org",
    sourceUrl: entry.url,
    manifest: manifestParsed.data,
    rules,
    agentGuide,
    installedAt: new Date().toISOString(),
    installedBy: null,
  };
}

/**
 * List org-wide extensions for `tenantId`, automatically seeding any `default: true` featured
 * extensions once per organization (admins can still remove them permanently).
 */
export async function listOrgExtensions(env: Env, tenantId: string): Promise<InstalledExtensionRecord[]> {
  const orgStub = env.ORG_DO.getByName(doNames.org(tenantId));
  const defaults = parseFeaturedExtensions(env).filter((e) => e.default);
  if (defaults.length === 0) {
    return (await orgStub.listExtensions()) as InstalledExtensionRecord[];
  }
  const { extensions, seededDefaults } = (await orgStub.listExtensionsWithSeededDefaults()) as {
    extensions: InstalledExtensionRecord[];
    seededDefaults: string[];
  };
  const seededSet = new Set(seededDefaults);
  const missing = defaults.filter((entry) => !seededSet.has(entry.id));
  if (missing.length === 0) return extensions;

  let seededAny = false;
  for (const entry of missing) {
    try {
      let record = await loadCachedExtensionRecordFromR2(env, entry);
      if (!record) {
        const res = await fetch(entry.url, {
          headers: {
            Accept: "application/octet-stream, application/gzip, */*",
            "User-Agent": "Flamingo-Extensions/1.0",
          },
          redirect: "follow",
        });
        if (!res.ok) continue;
        const tarball = new Uint8Array(await res.arrayBuffer());
        const bundle = await validateExtensionTarball(tarball, entry.sha256);
        await storeExtensionBundleInR2(env, bundle);
        record = {
          id: bundle.manifest.id,
          name: bundle.manifest.name,
          version: bundle.manifest.version,
          description: bundle.manifest.description ?? null,
          sha256: bundle.sha256,
          namespace: extensionCollectionFor(bundle.manifest.id),
          scope: "org",
          sourceUrl: entry.url,
          manifest: bundle.manifest,
          rules: bundle.rules,
          agentGuide: bundle.agentGuide,
          installedAt: new Date().toISOString(),
          installedBy: null,
        };
      }
      const seededRes = (await orgStub.seedDefaultExtension(record)) as { seeded: boolean };
      if (seededRes.seeded) seededAny = true;
    } catch {
      // Never block org/site reads if a remote default extension release is temporarily unreachable.
    }
  }
  return seededAny ? ((await orgStub.listExtensions()) as InstalledExtensionRecord[]) : extensions;
}

/** Merge org-wide and database-scoped installed extensions (org-wide takes precedence on ID collision). */
export async function listEffectiveExtensions(
  env: Env,
  tenantId: string,
  databaseId: string,
): Promise<InstalledExtensionRecord[]> {
  const [orgExts, dbExts] = await Promise.all([
    listOrgExtensions(env, tenantId),
    env.DATABASE_DO.getByName(doNames.database(tenantId, databaseId)).listInstalledExtensionsInternal() as Promise<
      InstalledExtensionRecord[]
    >,
  ]);
  const byId = new Map<string, InstalledExtensionRecord>();
  for (const ext of dbExts) byId.set(ext.id, ext);
  for (const ext of orgExts) byId.set(ext.id, ext); // org-wide cannot be overridden by a DB
  return [...byId.values()];
}
