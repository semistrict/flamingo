import {
  bindingSourceFile,
  FlamingoError,
  MAX_BATCH_OPS,
  MAX_TEMPLATE_DATA_BYTES,
  MAX_TEMPLATE_RECORDS,
  type AuditActor,
  type AuthContext,
  type BatchOperation,
  type CompositeIndexSpec,
  type DatabaseCopyAsset,
  type DatabaseCopyKind,
  type DatabaseCopyManifest,
  type DatabaseCopyPage,
  type DatabaseCopyResult,
  type DatabaseRulesBundle,
  type DbRefMarker,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type PageApi,
  type PageThemeMode,
  type ProjectSeedDocument,
  type RecordEnvelope,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import {
  clearIdentityValues,
  extractAssetIds,
  extractDbRefs,
  isDatabaseOwner,
  mapDbRefs,
  prepareRulesBundle,
  stripSecrets,
  type PreparedRulesBundle,
} from "@flamingo/core";
import type { AuditLogStore } from "./audit-log.ts";
import type { DatabaseObjects } from "./database-objects.ts";
import type { DatabaseQueryRunner } from "./database-query-runner.ts";
import { DEPLOY_REF } from "./git-site-serving.ts";
import type { RecordStore } from "./record-store.ts";

/**
 * The source and target sides of database copies (template instantiation, clones, and built-in
 * starter imports), over a DatabaseDO's documents. The copy's own DatabaseDO reads the source
 * page by page, so a copy of any size moves in bounded RPCs. Documents are read decoded (whether
 * or not the source encrypts its data); the copy writes them through its own write path, encoded
 * as it encodes data.
 */

/** A page holds at most this many documents… */
const COPY_PAGE_RECORDS = 500;
/** …and stops once its documents' JSON passes this size (one document is at most 1 MiB). */
const COPY_PAGE_BYTES = 4 * 1024 * 1024;
/** Documents decoded at a time while checking a template. */
const CHECK_PAGE_RECORDS = 100;

const utf8 = new TextEncoder();

/** Everything a built-in starter materializes into a fresh DatabaseDO under an `importToken`. */
export interface StarterImportPayload {
  rules: {
    rules: string;
    indexes: CompositeIndexSpec[];
    indexedFields: IndexedFieldsSpec[];
    fullTextFields: FullTextFieldsSpec[];
    vectorFields: VectorFieldsSpec[];
  };
  seed: ProjectSeedDocument[];
  apis: Array<{ id: string; api: PageApi }>;
  bindings: Array<{ name: string; description: string; source: string }>;
  pages: Array<{
    route: string;
    title?: string;
    slug?: string;
    contentType: string;
    body: string;
    spaFallback?: boolean;
    hideChrome?: boolean;
    theme?: PageThemeMode;
    cacheControl?: string;
  }>;
}

export interface DatabaseCopyMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface DatabaseCopyDependencies {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  meta: {
    get(key: string): string | null;
    set(key: string, value: string): void;
  };
  records: RecordStore;
  assetsStore: {
    copySource(): CopyAssetSource;
    copyAsset(asset: DatabaseCopyAsset): Promise<void>;
  };
  audit: Pick<AuditLogStore, "recordSync">;
  getMetaOrThrow(): DatabaseCopyMeta;
  assertOrg(auth: AuthContext): DatabaseCopyMeta;
  assertOwner(auth: AuthContext, action: string): AuthContext;
  hydrateAuth(auth: AuthContext): AuthContext;
  /** What a copy for someone who does not own this database may hold. */
  queryRunner: Pick<DatabaseQueryRunner, "canReadAndListSync">;
  actorFromAuth(auth: AuthContext): AuditActor;
  loadRulesBundleSync(): DatabaseRulesBundle;
  activateRulesFromGitSync(bundle: PreparedRulesBundle, actor: AuditActor, nowIso: string): unknown;
  openCopySource(
    orgId: string,
    databaseId: string,
  ): {
    exportCopyPage(cursor: string | null, reader: AuthContext | null): Promise<DatabaseCopyPage>;
    exportGitSiteSnapshots(): Promise<Array<{ ref: string; files: Array<{ path: string; body: Uint8Array }> }>>;
  };
  createRecord(
    auth: AuthContext,
    rawCollection: string,
    rawData: Record<string, unknown>,
    opts?: { id?: string; _copy?: boolean; _quiet?: boolean },
  ): Promise<unknown>;
  batch(auth: AuthContext, operations: BatchOperation[]): Promise<unknown>;
  commitSiteFiles(input: {
    ref?: string;
    files: ReadonlyMap<string, Uint8Array | string>;
    message?: string;
    syncOrg?: boolean;
    actor?: AuditActor;
    isOrgAdmin?: boolean;
  }): Promise<void>;
  syncSiteSummaryToOrg(meta: Pick<DatabaseCopyMeta, "orgId" | "databaseId">): Promise<void>;
}

/** The `import_token` value of a database whose copy was cancelled (closed for good). */
function cancelledImport(token: string): string {
  return `cancelled:${token}`;
}

/**
 * Coordinates copy/clone/template exports and copy/starter imports for a DatabaseDO,
 * including the `import_token` / `import_completed` lifecycle and importer concurrency guard.
 */
export class DatabaseCopyStore {
  /** Callers running a copy into this database, with the copy's token. */
  private readonly importers = new WeakMap<AuthContext, string>();

  constructor(private readonly deps: DatabaseCopyDependencies) {}

  /**
   * While a copy is filling the database, only that copy may touch it: anything else
   * written now could be lost if the copy fails and the database is removed again.
   */
  assertNotImportingSync(auth: AuthContext | null): void {
    const token = this.deps.meta.get("import_token");
    if (token && (auth === null || this.importers.get(auth) !== token)) {
      throw new FlamingoError("VERSION_CONFLICT", "This database is still being filled with a copy.", {
        hint: "Wait a moment and retry: it opens as soon as the copy is complete.",
      });
    }
  }

  /**
   * Where the copy holding `token` stands: still `pending`, `completed` (this database
   * recorded it), `cancelled`, or `unknown` (no record of it here).
   */
  async importState(token: string): Promise<"pending" | "completed" | "cancelled" | "unknown"> {
    const current = this.deps.meta.get("import_token");
    if (current === token) return "pending";
    if (current === cancelledImport(token)) return "cancelled";
    if (this.deps.meta.get("import_completed") === token) return "completed";
    return "unknown";
  }

  /**
   * Cancel the pending copy holding `token`, atomically: once this returns `true` the
   * database stays closed for good (the copy's own later writes are refused too), so it can be
   * removed without losing anything anyone was told was saved. `false`: it already completed or
   * belongs to another copy.
   */
  async cancelImport(token: string): Promise<boolean> {
    const current = this.deps.meta.get("import_token");
    if (current === cancelledImport(token)) return true;
    if (current !== token) return false;
    this.deps.meta.set("import_token", cancelledImport(token));
    return true;
  }

  /** Manifest for copying this database as a template (the Worker checks template visibility). */
  async exportTemplateManifest(): Promise<DatabaseCopyManifest> {
    const meta = this.deps.getMetaOrThrow();
    this.assertNotImportingSync(null);
    assertTemplateCopyable(this.deps.records, meta.databaseId);
    return this.copyManifestSync(meta, "template");
  }

  /**
   * Manifest for cloning this database into `clone` in the same organization. An owner's clone
   * holds everything; any other member's holds what Security Rules let them read. Audited here.
   */
  async exportCloneManifest(
    auth: AuthContext,
    clone: { databaseId: string; name: string },
  ): Promise<DatabaseCopyManifest> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth(auth);
    if (!hydrated.uid || hydrated.isGuest) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Only members of this organization can clone its databases.");
    }
    const readableOnly = !isDatabaseOwner(hydrated);
    this.deps.audit.recordSync({
      action: "database.clone",
      resourceType: "database",
      resourceId: meta.databaseId,
      resourceName: meta.name,
      actor: this.deps.actorFromAuth(hydrated),
      details: { cloneId: clone.databaseId, cloneName: clone.name, ...(readableOnly ? { readableOnly } : {}) },
    });
    return { ...this.copyManifestSync(meta, "clone"), ...(readableOnly ? { readableOnly } : {}) };
  }

  private copyManifestSync(meta: DatabaseCopyMeta, kind: DatabaseCopyKind): DatabaseCopyManifest {
    const records = this.deps.records.countSync();
    return {
      kind,
      sourceOrgId: meta.orgId,
      sourceDatabaseId: meta.databaseId,
      bundle: this.deps.loadRulesBundleSync(),
      records,
    };
  }

  /**
   * The page after `cursor` of this database's documents, read by a copy being filled from it:
   * all of them, or only those `reader` may read now.
   */
  async exportCopyPage(cursor: string | null, reader: AuthContext | null = null): Promise<DatabaseCopyPage> {
    if (!reader) {
      this.deps.getMetaOrThrow();
      return readCopyPage(this.deps.records, this.deps.assetsStore.copySource(), cursor);
    }
    this.deps.assertOrg(reader);
    const hydrated = this.deps.hydrateAuth(reader);
    return readCopyPage(this.deps.records, this.deps.assetsStore.copySource(), cursor, (record) =>
      this.deps.queryRunner.canReadAndListSync(hydrated, record),
    );
  }

  /** Whether this database is a copy that lacks documents its owner could not read in the source. */
  async isPartialCopy(): Promise<boolean> {
    return this.deps.meta.get("import_partial") === "1";
  }

  /**
   * Fill this (new, empty) database with a copy of the manifest's source: apply its rules bundle
   * (so documents are indexed under its field settings) and extensions, then read the source page
   * by page, copying each page's files in R2 and writing its documents through the normal write
   * path (indexes, refs, search, provenance, quotas). The caller must be this database's
   * owner, and the database opens only once the copy holding `importToken` completes.
   */
  async importCopy(
    auth: AuthContext,
    manifest: DatabaseCopyManifest,
    importToken: string,
  ): Promise<DatabaseCopyResult> {
    if (this.deps.meta.get("import_token") !== importToken) {
      throw new FlamingoError("VERSION_CONFLICT", "This database is not waiting for this copy.");
    }
    // This caller (this exact object) is the copy the database is waiting for.
    this.importers.set(auth, importToken);
    try {
      const result = await this.copyFrom(auth, manifest);
      // Open the database, recording the completion, unless the copy was cancelled meanwhile.
      this.deps.transactionSync(() => {
        if (this.deps.meta.get("import_token") !== importToken) {
          throw new FlamingoError("VERSION_CONFLICT", "This copy was cancelled.");
        }
        this.deps.sql.exec("DELETE FROM _meta WHERE k = 'import_token'");
        this.deps.meta.set("import_completed", importToken);
        if (result.partial) this.deps.meta.set("import_partial", "1");
      });
      return result;
    } finally {
      this.importers.delete(auth);
    }
  }

  private async copyFrom(auth: AuthContext, manifest: DatabaseCopyManifest): Promise<DatabaseCopyResult> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.assertOwner(auth, "fill this database with a copy");
    if (this.deps.records.countSync() > 0) {
      throw new FlamingoError("INVALID_QUERY", "Only an empty database can be filled with a copy.");
    }

    const actor = this.deps.actorFromAuth(hydrated);
    const isOrgAdmin = Boolean(hydrated.member?.roles.includes("admin"));
    const source = this.deps.openCopySource(manifest.sourceOrgId, manifest.sourceDatabaseId);
    const snapshots = await source.exportGitSiteSnapshots();
    const configSnapshots = snapshots.filter((s) => s.ref !== DEPLOY_REF);
    const deploySnapshots = snapshots.filter((s) => s.ref === DEPLOY_REF);

    if (configSnapshots.length > 0) {
      for (const snap of configSnapshots) {
        const siteFiles = new Map<string, Uint8Array>();
        for (const file of snap.files) siteFiles.set(file.path, file.body);
        await this.deps.commitSiteFiles({
          ref: snap.ref,
          files: siteFiles,
          message: "Copy site configuration",
          syncOrg: false,
          actor,
          isOrgAdmin,
        });
      }
    } else {
      const prepared = prepareRulesBundle(manifest.bundle);
      if (!prepared.ok) {
        const summary = prepared.diagnostics.map((d) => d.message).join("; ");
        throw new FlamingoError("INVALID_RULES", `Invalid rules bundle in copy manifest: ${summary}`, {
          details: { diagnostics: prepared.diagnostics },
        });
      }
      const nowIso = new Date().toISOString();
      this.deps.transactionSync(() => {
        this.deps.activateRulesFromGitSync(prepared.bundle, actor, nowIso);
      });
    }

    // References to the source itself now mean this copy (re-enriched on write).
    const toThisCopy = (ref: DbRefMarker): DbRefMarker =>
      ref.$dbRef === manifest.sourceDatabaseId ? { $dbRef: meta.databaseId, ...(ref.path ? { path: ref.path } : {}) } : ref;
    const copiedAssets = new Set<string>();
    const result: DatabaseCopyResult = { records: 0, assets: 0, clearedIdentities: 0, partial: false };
    let cursor: string | null = null;
    do {
      const page: DatabaseCopyPage = await source.exportCopyPage(cursor, manifest.readableOnly ? auth : null);
      for (const asset of page.assets) {
        if (copiedAssets.has(asset.id)) continue;
        await this.deps.assetsStore.copyAsset(asset);
        copiedAssets.add(asset.id);
      }
      for (const record of page.records) {
        await this.deps.createRecord(auth, record.collection, mapDbRefs(record.data, toThisCopy), {
          id: record.id,
          _copy: true,
          _quiet: true,
        });
      }
      result.records += page.records.length;
      result.clearedIdentities += page.clearedIdentities;
      result.partial ||= page.partial;
      cursor = page.nextCursor;
    } while (cursor !== null);
    if (result.partial && result.records === 0) {
      throw new FlamingoError("RULE_DENIED", "You can't read any document of this database, so there is nothing to copy.", {
        hint: "Ask one of the database's owners for access, or for a copy.",
      });
    }
    result.assets = copiedAssets.size;
    for (const snap of deploySnapshots) {
      const siteFiles = new Map<string, Uint8Array>();
      for (const file of snap.files) siteFiles.set(file.path, file.body);
      await this.deps.commitSiteFiles({
        ref: snap.ref,
        files: siteFiles,
        message: "Copy deployed site assets",
        syncOrg: false,
      });
    }
    await this.deps.syncSiteSummaryToOrg(meta);
    return result;
  }

  /**
   * Fill this (new, empty) database with a built-in starter: apply its rules & indexes (so seed
   * documents are indexed on insert), seed its initial documents in chunks, install its outside
   * APIs, stored bindings, and hosted site pages, and sync the site summary to OrgDO once at the
   * end. The caller must be this database's owner, and the database opens only once the import
   * holding `importToken` completes.
   */
  async importStarter(
    auth: AuthContext,
    payload: StarterImportPayload,
    importToken: string,
  ): Promise<void> {
    if (this.deps.meta.get("import_token") !== importToken) {
      throw new FlamingoError("VERSION_CONFLICT", "This database is not waiting for this starter.");
    }
    // This caller (this exact object) is the import the database is waiting for.
    this.importers.set(auth, importToken);
    try {
      await this.fillStarter(auth, payload);
      // Open the database, recording the completion, unless the import was cancelled meanwhile.
      this.deps.transactionSync(() => {
        if (this.deps.meta.get("import_token") !== importToken) {
          throw new FlamingoError("VERSION_CONFLICT", "This starter import was cancelled.");
        }
        this.deps.sql.exec("DELETE FROM _meta WHERE k = 'import_token'");
        this.deps.meta.set("import_completed", importToken);
      });
    } finally {
      this.importers.delete(auth);
    }
  }

  private async fillStarter(auth: AuthContext, payload: StarterImportPayload): Promise<void> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.assertOwner(auth, "fill this database with a starter");
    if (this.deps.records.countSync() > 0) {
      throw new FlamingoError("INVALID_QUERY", "Only an empty database can be filled with a starter.");
    }

    // 1. Commit starter Security Rules, index specs, APIs, bindings, and hosted site files to Git
    //    (`refs/heads/main`) first so config activates before seeded documents are inserted.
    const files = new Map<string, string>();
    files.set("flamingo.rules", payload.rules.rules);

    const manifest: Record<string, unknown> = {};
    if (payload.rules.indexes.length > 0) manifest.indexes = payload.rules.indexes;
    if (payload.rules.indexedFields.length > 0) manifest.indexedFields = payload.rules.indexedFields;
    if (payload.rules.fullTextFields.length > 0) manifest.fullTextFields = payload.rules.fullTextFields;
    if (payload.rules.vectorFields.length > 0) manifest.vectorFields = payload.rules.vectorFields;

    for (const { id, api } of payload.apis) {
      files.set(`apis/${id}.jsonc`, JSON.stringify(api, null, 2));
    }

    if (payload.bindings.length > 0) {
      const bindingsManifest: Record<string, { description: string; source: string }> = {};
      for (const binding of payload.bindings) {
        const sourcePath = bindingSourceFile(binding.name);
        files.set(sourcePath, binding.source);
        bindingsManifest[binding.name] = {
          description: binding.description,
          source: sourcePath,
        };
      }
      manifest.bindings = bindingsManifest;
    }

    if (payload.pages.length > 0) {
      const siteConfig: Record<string, unknown> = { dir: "pages" };
      for (const page of payload.pages) {
        const cleanRoute = page.route.replace(/^\/+/, "");
        const relPath =
          !cleanRoute
            ? "pages/index.html"
            : cleanRoute.endsWith("/")
              ? `pages/${cleanRoute}index.html`
              : cleanRoute.includes(".")
                ? `pages/${cleanRoute}`
                : `pages/${cleanRoute}.html`;
        files.set(relPath, page.body);
        if (page.hideChrome !== undefined && siteConfig.hideChrome === undefined) {
          siteConfig.hideChrome = page.hideChrome;
        }
        if (page.theme !== undefined && siteConfig.theme === undefined) {
          siteConfig.theme = page.theme;
        }
        if (page.cacheControl !== undefined && siteConfig.cacheControl === undefined) {
          siteConfig.cacheControl = page.cacheControl;
        }
        if (page.spaFallback === true && siteConfig.spa === undefined) {
          siteConfig.spa = true;
        }
      }
      manifest.site = siteConfig;
    }

    if (Object.keys(manifest).length > 0) {
      files.set("flamingo.jsonc", JSON.stringify(manifest, null, 2));
    }

    await this.deps.commitSiteFiles({
      files,
      message: "Seed starter site",
      syncOrg: false,
      actor: this.deps.actorFromAuth(hydrated),
      isOrgAdmin: Boolean(hydrated.member?.roles.includes("admin")),
    });

    // 2. Seed initial documents in MAX_BATCH_OPS chunks.
    if (payload.seed.length > 0) {
      const operations: BatchOperation[] = payload.seed.map((doc) => ({
        op: "create",
        collection: doc.collection,
        ...(doc.id ? { id: doc.id } : {}),
        data: doc.data,
      }));
      for (let i = 0; i < operations.length; i += MAX_BATCH_OPS) {
        await this.deps.batch(auth, operations.slice(i, i + MAX_BATCH_OPS));
      }
    }

    await this.deps.syncSiteSummaryToOrg(meta);
  }
}

/**
 * Refuse to copy `databaseId` as a template unless it is small and self-contained: it travels to
 * other organizations, where its `$dbRef`s to other databases and its sealed `$identity` values
 * (bound to this database) would mean nothing.
 */
export function assertTemplateCopyable(records: RecordStore, databaseId: string): void {
  const count = records.countSync();
  if (count > MAX_TEMPLATE_RECORDS) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Templates hold at most ${MAX_TEMPLATE_RECORDS} documents; this database has ${count}.`,
      { hint: "Clone the database within your organization instead (database_manage({ action: 'clone' })): clones have no size cap." },
    );
  }
  let bytes = 0;
  let withIdentity: string | null = null;
  let foreignRef: { path: string; targetDatabaseId: string } | null = null;
  for (let after = ""; ; ) {
    const page = records.pageSync(after, CHECK_PAGE_RECORDS);
    if (page.length === 0) break;
    for (const { record, json } of page) {
      bytes += utf8.encode(json).byteLength;
      if (withIdentity === null && json.includes('"$identity"')) withIdentity = record.path;
      if (foreignRef === null && json.includes('"$dbRef"')) {
        const foreign = extractDbRefs(record.data).find((ref) => ref.targetDatabaseId !== databaseId);
        if (foreign) foreignRef = { path: record.path, targetDatabaseId: foreign.targetDatabaseId };
      }
    }
    after = page.at(-1)!.record.path;
  }
  if (bytes > MAX_TEMPLATE_DATA_BYTES) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Template documents may total at most ${MAX_TEMPLATE_DATA_BYTES / (1024 * 1024)} MiB of JSON; this database has ${(bytes / (1024 * 1024)).toFixed(1)} MiB.`,
      { hint: "Move large values into files ($asset): they are copied object by object, outside the documents." },
    );
  }
  if (withIdentity) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Templates cannot contain $identity values (found in '${withIdentity}'): they are sealed to the database that minted them.`,
    );
  }
  if (foreignRef) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Templates cannot reference other databases ('${foreignRef.path}' references '${foreignRef.targetDatabaseId}').`,
      { hint: "Copies live in other organizations, where those databases don't exist. Remove the $dbRef or point it at this database." },
    );
  }
}

/**
 * The documents after `cursor` (a document path; `null` = from the start), in path order, ready to
 * copy: secrets stripped (they are sealed to this database and never leave it) and `$identity`
 * values cleared, with the committed files they reference (and the keys to read their objects).
 * Documents (and the files only they reference) that are not `readable` are left out.
 */
export async function readCopyPage(
  records: RecordStore,
  assets: CopyAssetSource,
  cursor: string | null,
  readable?: (record: RecordEnvelope) => boolean,
): Promise<DatabaseCopyPage> {
  const rows = records.pageSync(cursor ?? "", COPY_PAGE_RECORDS);

  const page: DatabaseCopyPage["records"] = [];
  let bytes = 0;
  let clearedIdentities = 0;
  let partial = false;
  let seen = 0;
  for (const { record, json } of rows) {
    if (page.length > 0 && bytes >= COPY_PAGE_BYTES) break;
    seen += 1;
    if (readable && !readable(record)) {
      partial = true;
      continue;
    }
    bytes += json.length;
    const { data, cleared } = clearIdentityValues(stripSecrets(record.data));
    clearedIdentities += cleared;
    page.push({ collection: record.collection, id: record.id, data });
  }

  const morePages = seen < rows.length || rows.length === COPY_PAGE_RECORDS;
  return {
    records: page,
    assets: await readReferencedAssets(assets, page),
    clearedIdentities,
    partial,
    nextCursor: morePages ? rows[seen - 1]!.record.path : null,
  };
}

/** Where a copy's files come from: the source's file rows, and how to read their objects. */
export interface CopyAssetSource {
  sql: SqlStorage;
  objects: Pick<DatabaseObjects, "ref">;
}

async function readReferencedAssets(assets: CopyAssetSource, records: DatabaseCopyPage["records"]): Promise<DatabaseCopyAsset[]> {
  const ids = [...new Set(records.flatMap((r) => extractAssetIds(r.data)))];
  if (ids.length === 0) return [];
  const rows = assets.sql
    .exec<{
      id: string;
      object_key: string;
      object_key_id: string | null;
      filename: string;
      mime_type: string;
      size_bytes: number;
      sha256: string | null;
    }>(
      `SELECT id, object_key, object_key_id, filename, mime_type, size_bytes, sha256 FROM _assets
       WHERE status IN ('committed', 'staged_verified') AND id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    )
    .toArray();
  return Promise.all(
    rows.map(async (a) => ({
      id: a.id,
      object: await assets.objects.ref(a),
      filename: a.filename ?? "",
      mimeType: a.mime_type,
      sizeBytes: Number(a.size_bytes),
      sha256: a.sha256,
    })),
  );
}
