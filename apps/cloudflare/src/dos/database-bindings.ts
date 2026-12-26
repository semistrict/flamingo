import {
  BINDING_NAME_RE,
  FlamingoError,
  hasScope,
  MAX_LOG_MESSAGE_LENGTH,
  parseBindingDefinition,
  RESERVED_ENV_NAMES,
  type AuditActor,
  type AuthContext,
  type BindingDefinition,
  type InstalledBinding,
  type RecordEnvelope,
  type UsageMetric,
} from "@flamingo/protocol";
import {
  bindingModule,
  codeCallerOf,
  type CodeEnvGrant,
  type CodeRunRecord,
  type StoredBinding,
} from "@flamingo/core";
import { WorkerLoaderCodeRuntime } from "../code/worker-loader-runtime.ts";
import type { Env } from "../env.ts";
import type { DatabaseLogStore, NewLogEntry } from "./database-logs.ts";
import type { DatabaseRulesStore } from "./database-rules.ts";

export const BINDING_VIRTUAL_COLLECTION = "flamingo:bindings";

export function bindingVirtualPath(name: string): string {
  return `${BINDING_VIRTUAL_COLLECTION}/${name}`;
}

export const BINDINGS_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _site_bindings (
    name TEXT PRIMARY KEY,
    description TEXT NOT NULL,
    source TEXT NOT NULL,
    methods_json TEXT NOT NULL,
    types TEXT NOT NULL,
    type_warnings_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`;

export interface ValidatedBinding {
  name: string;
  definition: BindingDefinition;
  methods: string[];
  types: string;
  typeWarnings: string[];
}

export interface SiteBindingRecord extends ValidatedBinding {
  version: number;
  updatedAt: string;
}

export interface DatabaseBindingsMeta {
  orgId: string;
  databaseId: string;
}

export interface DatabaseBindingsDependencies {
  /** Durable Object SQLite primitive only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  /** Worker binding for the Dynamic Worker Loader (`LOADER`). */
  env: Pick<Env, "LOADER">;
  /** Security Rules sub-store for binding `invoke` / `get` / `list` authorization. */
  rulesStore: Pick<DatabaseRulesStore, "rules">;
  /** Database log store for recording code and binding execution runs. */
  logs: Pick<DatabaseLogStore, "append">;
  /** Narrow DatabaseDO metadata, auth, quota, and metering callbacks. */
  getMetaOrThrow(): DatabaseBindingsMeta;
  assertOrg(auth: AuthContext): DatabaseBindingsMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  ensureQuota(meta: DatabaseBindingsMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

type SiteBindingRow = {
  name: string;
  description: string;
  source: string;
  methods_json: string;
  types: string;
  type_warnings_json: string;
  version: number;
  updated_at: string;
};

function parseStringArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function syntheticBindingRecord(row: SiteBindingRow): RecordEnvelope {
  return {
    id: row.name,
    path: bindingVirtualPath(row.name),
    collection: BINDING_VIRTUAL_COLLECTION,
    version: Number(row.version),
    createdAt: row.updated_at,
    updatedAt: row.updated_at,
    ownerId: null,
    sessionId: null,
    createdBy: null,
    updatedBy: null,
    data: {
      description: row.description,
      source: row.source,
    },
  };
}

function rowToSiteBinding(row: SiteBindingRow): SiteBindingRecord {
  return {
    name: row.name,
    definition: { description: row.description, source: row.source },
    methods: parseStringArray(row.methods_json),
    types: row.types,
    typeWarnings: parseStringArray(row.type_warnings_json),
    version: Number(row.version),
    updatedAt: row.updated_at,
  };
}

/**
 * Derived stored bindings (`_site_bindings`, populated from Git `bindings/*.ts`) and `code_execute`
 * environment authorization sub-store for `DatabaseDO`: validates binding modules via oxc +
 * Dynamic Worker Loader ONLY on Git push/deploy, enforces `allow invoke` on virtual paths
 * `/flamingo:bindings/{name}`, meters `code.execute` / `binding.open`, and appends code run logs.
 */
export class DatabaseBindingsStore {
  constructor(private readonly deps: DatabaseBindingsDependencies) {}

  /**
   * Compile and inspect a binding module via oxc + Dynamic Worker Loader.
   * Called ONLY on Git push / site deploy before updating `_git_refs`.
   */
  async validateSource(name: string, data: Record<string, unknown>): Promise<ValidatedBinding> {
    const definition = parseBindingDefinition(name, data);
    const meta = this.deps.getMetaOrThrow();
    const runtime = new WorkerLoaderCodeRuntime(this.deps.env.LOADER, `${meta.orgId}/${meta.databaseId}`);
    const inspected = await runtime.inspect(await bindingModule(definition.source));
    if ("thrown" in inspected) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Binding '${name}' does not load: ${inspected.thrown.name}: ${inspected.thrown.message}`,
        {
          details: { binding: name, ...(inspected.thrown.stack ? { stack: inspected.thrown.stack } : {}) },
          hint: "A binding's source is one TypeScript (or JavaScript) module whose default export is a class with at least one method; it can import cloudflare:workers, nothing else.",
        },
      );
    }
    return {
      name,
      definition,
      methods: inspected.methods,
      types: inspected.types,
      typeWarnings: inspected.typeWarnings,
    };
  }

  /** Reconcile derived `_site_bindings` from a validated Git commit inside `transactionSync()`. */
  syncFromGitSync(bindings: readonly ValidatedBinding[], nowIso: string): { changed: boolean } {
    const existingRows = this.deps.sql
      .exec<SiteBindingRow>(
        "SELECT name, description, source, methods_json, types, type_warnings_json, version, updated_at FROM _site_bindings",
      )
      .toArray();
    const existingByName = new Map(existingRows.map((row) => [row.name, row]));
    const nextNames = new Set(bindings.map((b) => b.name));

    let changed = false;

    for (const prev of existingRows) {
      if (!nextNames.has(prev.name)) {
        this.deps.sql.exec("DELETE FROM _site_bindings WHERE name = ?", prev.name);
        changed = true;
      }
    }

    for (const next of bindings) {
      const methodsJson = JSON.stringify(next.methods);
      const warningsJson = JSON.stringify(next.typeWarnings);
      const prev = existingByName.get(next.name);
      if (prev) {
        const same =
          prev.description === next.definition.description &&
          prev.source === next.definition.source &&
          prev.methods_json === methodsJson &&
          prev.types === next.types &&
          prev.type_warnings_json === warningsJson;
        if (!same) {
          this.deps.sql.exec(
            `UPDATE _site_bindings
             SET description = ?, source = ?, methods_json = ?, types = ?, type_warnings_json = ?, version = ?, updated_at = ?
             WHERE name = ?`,
            next.definition.description,
            next.definition.source,
            methodsJson,
            next.types,
            warningsJson,
            Number(prev.version) + 1,
            nowIso,
            next.name,
          );
          changed = true;
        }
      } else {
        this.deps.sql.exec(
          `INSERT INTO _site_bindings (name, description, source, methods_json, types, type_warnings_json, version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
          next.name,
          next.definition.description,
          next.definition.source,
          methodsJson,
          next.types,
          warningsJson,
          nowIso,
        );
        changed = true;
      }
    }

    return { changed };
  }

  purgeSync(): void {
    this.deps.sql.exec("DELETE FROM _site_bindings");
  }

  private allRowsSync(): SiteBindingRow[] {
    return this.deps.sql
      .exec<SiteBindingRow>(
        "SELECT name, description, source, methods_json, types, type_warnings_json, version, updated_at FROM _site_bindings ORDER BY name ASC",
      )
      .toArray();
  }

  private getRowSync(name: string): SiteBindingRow | null {
    if (!BINDING_NAME_RE.test(name) || RESERVED_ENV_NAMES.has(name)) return null;
    return (
      this.deps.sql
        .exec<SiteBindingRow>(
          "SELECT name, description, source, methods_json, types, type_warnings_json, version, updated_at FROM _site_bindings WHERE name = ?",
          name,
        )
        .toArray()[0] ?? null
    );
  }

  /** Rules paths of every stored binding, e.g. `flamingo:bindings/BOARD`. */
  listPathsSync(): string[] {
    return this.allRowsSync().map((row) => syntheticBindingRecord(row).path);
  }

  hasStoredBindingSync(name: string): boolean {
    return this.getRowSync(name) !== null;
  }

  hasStoredBindingsSync(): boolean {
    return this.deps.sql.exec("SELECT 1 FROM _site_bindings LIMIT 1").toArray().length > 0;
  }

  getStoredBindingSync(name: string): SiteBindingRecord | null {
    const row = this.getRowSync(name);
    return row ? rowToSiteBinding(row) : null;
  }

  /** Read-only listing for `bindings_manage({ action: 'list' })` and Console bindings inspector. */
  async listBindings(auth: AuthContext): Promise<SiteBindingRecord[]> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth({ ...auth, bindingId: null });
    const rules = this.deps.rulesStore.rules();
    return this.allRowsSync()
      .filter((row) => {
        const rec = syntheticBindingRecord(row);
        return rules.authorize({ method: "list", path: rec.path, auth: hydrated, resource: rec }).allowed;
      })
      .map(rowToSiteBinding);
  }

  /** Read-only single binding lookup for `bindings_manage({ action: 'get' })`. */
  async getBinding(auth: AuthContext, name: string): Promise<InstalledBinding & { path: string }> {
    this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth({ ...auth, bindingId: null });
    const row = this.getRowSync(name);
    if (!row) {
      throw new FlamingoError("NOT_FOUND", `This database has no binding '${name}'.`, {
        details: { binding: name },
        hint: "List what env holds with code_describe({ databaseId }).",
      });
    }
    const rec = syntheticBindingRecord(row);
    this.deps.rulesStore.rules().assertAllowed({ method: "get", path: rec.path, auth: hydrated, resource: rec });
    return {
      name: row.name,
      path: rec.path,
      description: row.description,
      source: row.source,
      version: Number(row.version),
      updatedAt: row.updated_at,
    };
  }

  /** The stored bindings this caller may use from `code_execute` code (`allow invoke` on `/flamingo:bindings/{name}`). */
  async listCodeBindings(auth: AuthContext): Promise<StoredBinding[]> {
    this.deps.assertOrg(auth);
    return this.listCodeBindingsSync(this.deps.hydrateAuth({ ...auth, bindingId: null }));
  }

  private listCodeBindingsSync(hydrated: AuthContext): StoredBinding[] {
    const rules = this.deps.rulesStore.rules();
    return this.allRowsSync()
      .flatMap((row) => {
        const rec = syntheticBindingRecord(row);
        if (!rules.authorize({ method: "invoke", path: rec.path, auth: hydrated, resource: rec }).allowed) {
          return [];
        }
        const readable = rules.authorize({ method: "get", path: rec.path, auth: hydrated, resource: rec }).allowed;
        return [
          {
            name: row.name,
            definition: { description: row.description, source: row.source },
            readable,
          } satisfies StoredBinding,
        ];
      });
  }

  /**
   * Authorize a `code_execute` run: the credential reads (`data:read`) and quota remains. Counts
   * one `code.execute`. Returns who it runs for, the bindings its code may use (`allow invoke`),
   * and every binding (what bindings themselves may use: they are trusted server code).
   */
  async prepareCodeExecution(auth: AuthContext): Promise<CodeEnvGrant> {
    const meta = this.deps.assertOrg(auth);
    const hydrated = this.deps.hydrateAuth({ ...auth, bindingId: null });
    const grant = this.codeEnvGrantSync(hydrated);
    await this.deps.ensureQuota(meta, 1);
    this.deps.chargeUsageSync(hydrated, "code.execute", 1);
    return grant;
  }

  /**
   * Authorize a page's or client's `env` (`env()` on its database capability) as a run is
   * authorized, without counting one: each binding it starts counts (`prepareBinding`).
   */
  async prepareCodeConnection(auth: AuthContext): Promise<CodeEnvGrant> {
    this.deps.assertOrg(auth);
    return this.codeEnvGrantSync(this.deps.hydrateAuth({ ...auth, bindingId: null }));
  }

  /** `env` for `hydrated`, which must read (`data:read`): who it is, its bindings (`allow invoke`), and every binding. */
  private codeEnvGrantSync(hydrated: AuthContext): CodeEnvGrant {
    if (!hasScope(hydrated, "data:read")) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Using a database's env (code, bindings) needs the 'data:read' scope.", {
        details: { requiredScope: "data:read" },
      });
    }
    return {
      caller: codeCallerOf(hydrated),
      bindings: this.listCodeBindingsSync(hydrated).map((b) => b.name),
      allBindings: this.allRowsSync().map((row) => row.name),
    };
  }

  /**
   * Start binding `name` for a run of `auth`'s: it exists and quota remains (no rules: who may
   * use it from code was settled when the run started, and bindings are trusted). Counts one
   * `binding.open`.
   */
  async prepareBinding(auth: AuthContext, name: string): Promise<StoredBinding> {
    const meta = this.deps.assertOrg(auth);
    const row = this.getRowSync(name);
    if (!row) {
      throw new FlamingoError("NOT_FOUND", `This database has no binding '${name}'.`, {
        details: { binding: name },
        hint: "List what env holds with code_describe({ databaseId }).",
      });
    }
    await this.deps.ensureQuota(meta, 1);
    this.deps.chargeUsageSync(this.deps.hydrateAuth(auth), "binding.open", 1);
    return {
      name: row.name,
      definition: { description: row.description, source: row.source },
    };
  }

  /** Add a finished run (of `code_execute` code, or of one binding instance) to the log: its console output, and its failure. */
  async recordCodeRun(auth: AuthContext, run: CodeRunRecord): Promise<void> {
    this.deps.assertOrg(auth);
    const actor = this.deps.actorFromAuth(this.deps.hydrateAuth(auth));
    const route = run.binding ?? "code_execute";
    const details = { durationMs: run.durationMs };
    const entries: NewLogEntry[] = run.logs.map((line) => ({
      level: line.level,
      source: "code",
      message: line.message.slice(0, MAX_LOG_MESSAGE_LENGTH),
      route,
      actor,
      details,
    }));
    if (run.droppedLogs > 0) {
      entries.push({
        level: "warn",
        source: "code",
        message: `${run.droppedLogs} more console ${run.droppedLogs === 1 ? "line was" : "lines were"} not kept (a run keeps ${run.logs.length}).`,
        route,
        actor,
        details,
      });
    }
    if (!run.ok && run.error) {
      entries.push({
        level: "error",
        source: "code",
        message: `${run.binding ? `Starting ${run.binding}` : "code_execute"} failed: ${run.error.message}`.slice(
          0,
          MAX_LOG_MESSAGE_LENGTH,
        ),
        code: run.error.code,
        route,
        actor,
        details,
      });
    }
    this.deps.logs.append(entries);
  }
}
