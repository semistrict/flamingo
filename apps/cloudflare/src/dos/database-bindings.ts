import {
  BINDING_NAME_RE,
  FlamingoError,
  hasScope,
  MAX_LOG_MESSAGE_LENGTH,
  parseBindingDefinition,
  RESERVED_BINDINGS_COLLECTION,
  RESERVED_ENV_NAMES,
  type AuditActor,
  type AuthContext,
  type BindingDefinition,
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
import type { RecordStore } from "./record-store.ts";

export interface DatabaseBindingsMeta {
  orgId: string;
  databaseId: string;
}

export interface DatabaseBindingsDependencies {
  /** Worker binding for the Dynamic Worker Loader (`LOADER`). */
  env: Pick<Env, "LOADER">;
  /** Document store for reading `flamingo:bindings`. */
  records: Pick<RecordStore, "whereSync">;
  /** Security Rules sub-store for binding `invoke` authorization. */
  rulesStore: Pick<DatabaseRulesStore, "rules">;
  /** Database log store for recording code and binding execution runs. */
  logs: Pick<DatabaseLogStore, "append">;
  /** Narrow DatabaseDO metadata, auth, record, quota, and metering callbacks. */
  getMetaOrThrow(): DatabaseBindingsMeta;
  assertOrg(auth: AuthContext): DatabaseBindingsMeta;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  getRecordSync(docPath: string): RecordEnvelope | null;
  ensureQuota(meta: DatabaseBindingsMeta, neededOps: number): Promise<void>;
  chargeUsageSync(auth: AuthContext, metric: UsageMetric, units: number, deductFromOpLease?: boolean): number;
}

/**
 * Stored bindings (`flamingo:bindings`) and `code_execute` environment authorization sub-store
 * for `DatabaseDO`: validates binding modules via Dynamic Worker Loader, enforces `allow invoke`
 * rules, meters `code.execute` / `binding.open`, and appends code run logs.
 */
export class DatabaseBindingsStore {
  constructor(private readonly deps: DatabaseBindingsDependencies) {}

  /** Refuse (`INVALID_QUERY`) a `flamingo:bindings` document that is not a binding, or whose module does not load as one. */
  async assertBindingLoads(name: string, data: Record<string, unknown>): Promise<void> {
    const definition = parseBindingDefinition(name, data);
    const meta = this.deps.getMetaOrThrow();
    const runtime = new WorkerLoaderCodeRuntime(this.deps.env.LOADER, `${meta.orgId}/${meta.databaseId}`);
    // Keyed like every load of it, so what compiling it produced is there for its runs.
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
  }

  /** The binding stored at `record`, or `null` when the document is not a valid binding (written before validation, or by a restore). */
  private storedBindingSync(record: RecordEnvelope): BindingDefinition | null {
    try {
      return parseBindingDefinition(record.id, record.data);
    } catch {
      return null;
    }
  }

  /** Every valid stored binding, in name order, with its document. */
  private storedBindingsSync(): Array<{ binding: StoredBinding; record: RecordEnvelope }> {
    return this.deps.records
      .whereSync("collection_path = ?", [RESERVED_BINDINGS_COLLECTION], { orderBy: "path" })
      .flatMap((record) => {
        const definition = this.storedBindingSync(record);
        return definition ? [{ binding: { name: record.id, definition }, record }] : [];
      });
  }

  /** The stored bindings this caller may use from `code_execute` code (`allow invoke` on `/flamingo:bindings/{name}`), whole. */
  async listCodeBindings(auth: AuthContext): Promise<StoredBinding[]> {
    this.deps.assertOrg(auth);
    return this.listCodeBindingsSync(this.deps.hydrateAuth({ ...auth, bindingId: null }));
  }

  private listCodeBindingsSync(hydrated: AuthContext): StoredBinding[] {
    const rules = this.deps.rulesStore.rules();
    return this.storedBindingsSync()
      .filter(({ record }) =>
        rules.authorize({ method: "invoke", path: record.path, auth: hydrated, resource: record }).allowed,
      )
      .map(({ binding }) => binding);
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
      allBindings: this.storedBindingsSync().map(({ binding }) => binding.name),
    };
  }

  /**
   * Start binding `name` for a run of `auth`'s: it exists and quota remains (no rules: who may
   * use it from code was settled when the run started, and bindings are trusted). Counts one
   * `binding.open`.
   */
  async prepareBinding(auth: AuthContext, name: string): Promise<StoredBinding> {
    const meta = this.deps.assertOrg(auth);
    const record =
      BINDING_NAME_RE.test(name) && !RESERVED_ENV_NAMES.has(name)
        ? this.deps.getRecordSync(`${RESERVED_BINDINGS_COLLECTION}/${name}`)
        : null;
    const definition = record ? this.storedBindingSync(record) : null;
    if (!record || !definition) {
      throw new FlamingoError("NOT_FOUND", `This database has no binding '${name}'.`, {
        details: { binding: name },
        hint: "List what env holds with code_describe({ databaseId }).",
      });
    }
    await this.deps.ensureQuota(meta, 1);
    this.deps.chargeUsageSync(this.deps.hydrateAuth(auth), "binding.open", 1);
    return { name, definition };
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
