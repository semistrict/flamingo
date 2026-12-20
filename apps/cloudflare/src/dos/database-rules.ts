import {
  FlamingoError,
  isCommentsPath,
  parseDocumentPath,
  RESERVED_APIS_COLLECTION,
  RESERVED_BINDINGS_COLLECTION,
  RulesTestInputSchema,
  slugifyMentionHandle,
  type ActiveRulesBundle,
  type ActorAgentContext,
  type AuditActor,
  type AuthContext,
  type DatabaseChangeArea,
  type DatabaseRulesBundle,
  type InboxDetailValue,
  type InboxEventKind,
  type RecordEnvelope,
  type RulesApplyResult,
  type RulesPlanResult,
  type RulesTestInput,
  type RulesTestResult,
  type SecurityAuditReport,
} from "@flamingo/protocol";
import {
  compiledCommentsRules,
  compileRules,
  DatabaseRules,
  defaultRulesBundle,
  isDatabaseOwner,
  prepareRulesBundle,
  runSecurityAudit,
  sha256Hex,
  type AuthorizeInput,
  type AuthorizeResult,
  type CompiledRules,
  type PreparedRulesBundle,
  type RulesDocument,
} from "@flamingo/core";
import type { AuditLogStore } from "./audit-log.ts";
import { indexSignature } from "./database-indexes.ts";
import type { IndexRebuild } from "./index-rebuild.ts";
import { bumpAccessResyncSeqSync } from "./live-query/types.ts";

export const RULES_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _rules (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    bundle_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL
  );
`;

/** Built-in collections only owners write or delete (what each holds, for messages). */
const OWNER_MANAGED_COLLECTIONS: ReadonlyMap<string, string> = new Map([
  [RESERVED_APIS_COLLECTION, "outside APIs"],
  [RESERVED_BINDINGS_COLLECTION, "bindings"],
]);

/** Whether a collection or document path targets a retired legacy `ext:*` namespace. */
export function isLegacyExtPath(path: string): boolean {
  return path.replace(/^\/+|\/+$/g, "").startsWith("ext:");
}

const LEGACY_EXT_RULES_SOURCE = `
function isOwner() {
  return request.auth != null
    && request.auth.token.flamingo.org_member == true
    && request.auth.token.flamingo.is_owner == true;
}

match /{document=**} {
  allow read, delete: if isOwner();
}
`.trim();

let cachedCompiledLegacyExtRules: CompiledRules | null = null;

/** Compiled lockdown rules for retired legacy `ext:*` collections (owners only; deny-all for non-owners). */
export function compiledLegacyExtRules(): CompiledRules {
  if (cachedCompiledLegacyExtRules) return cachedCompiledLegacyExtRules;
  const result = compileRules(LEGACY_EXT_RULES_SOURCE);
  if (!result.ok) {
    throw new FlamingoError(
      "INTERNAL_ERROR",
      `Built-in legacy ext: rules failed to compile: ${result.diagnostics.map((d) => d.message).join("; ")}`,
    );
  }
  cachedCompiledLegacyExtRules = result.rules;
  return cachedCompiledLegacyExtRules;
}

/**
 * Stored bindings (`bindingId`), service principals (without role simulation or `enforceRules`),
 * and explicit internal `enforceRules === false` owner overrides always bypass built-in collection
 * rules (honoring the invariant that bindings' `this.env.DB` evaluates no Security Rules).
 */
function hasTrustedRulesBypass(auth: AuthContext): boolean {
  if (!isDatabaseOwner(auth)) return false;
  return Boolean(
    auth.bindingId ||
      auth.enforceRules === false ||
      (!auth.roleSimulation && !auth.enforceRules && auth.principalType === "service"),
  );
}

export type CommentsPageAccessCheck = (
  auth: AuthContext,
  docPath: string,
  recordData?: Record<string, unknown> | null,
  batchState?: ReadonlyMap<string, RulesDocument | null>,
) => boolean;

class CommentsDatabaseRules extends DatabaseRules {
  private readonly trusted: DatabaseRules;
  private readonly canAccessCommentsPage?: CommentsPageAccessCheck;

  constructor(
    compiled: CompiledRules,
    documents: { get(docPath: string): RulesDocument | null },
    canAccessCommentsPage?: CommentsPageAccessCheck,
  ) {
    super(compiled, documents, { bypassOwners: false });
    this.trusted = new DatabaseRules(compiled, documents, { bypassOwners: true });
    this.canAccessCommentsPage = canAccessCommentsPage;
  }

  override authorize(input: AuthorizeInput): AuthorizeResult {
    if (hasTrustedRulesBypass(input.auth)) {
      return this.trusted.authorize(input);
    }
    if (this.canAccessCommentsPage) {
      if (
        input.resource &&
        !this.canAccessCommentsPage(input.auth, input.path, input.resource.data, input.batchBefore)
      ) {
        return { allowed: false, bypass: null, evaluations: [] };
      }
      if (
        input.requestData &&
        !this.canAccessCommentsPage(input.auth, input.path, input.requestData, input.batchAfter)
      ) {
        return { allowed: false, bypass: null, evaluations: [] };
      }
      if (
        !input.resource &&
        !input.requestData &&
        !this.canAccessCommentsPage(input.auth, input.path, null)
      ) {
        return { allowed: false, bypass: null, evaluations: [] };
      }
    }
    return super.authorize(input);
  }

  override assertAllowed(input: AuthorizeInput): void {
    if (hasTrustedRulesBypass(input.auth)) {
      this.trusted.assertAllowed(input);
      return;
    }
    super.assertAllowed(input);
  }

  override assertQueryAllowed(input: Parameters<DatabaseRules["assertQueryAllowed"]>[0]): void {
    if (hasTrustedRulesBypass(input.auth)) {
      this.trusted.assertQueryAllowed(input);
      return;
    }
    super.assertQueryAllowed(input);
  }
}

/** Stored form of a rules bundle: canonical source text plus index settings. */
export function serializeRulesBundle(bundle: PreparedRulesBundle): string {
  return JSON.stringify({
    rules: bundle.source,
    indexes: bundle.indexes,
    indexedFields: bundle.indexedFields,
    fullTextFields: bundle.fullTextFields,
    vectorFields: bundle.vectorFields,
  });
}

function formatDiagnostic(d: { message: string; line?: number; column?: number }): string {
  return d.line ? `${d.message} (line ${d.line}, column ${d.column})` : d.message;
}

type ParsedRulesTestAuth = ReturnType<typeof RulesTestInputSchema.parse>["auth"];

function buildSimulatedActorAgent(raw: NonNullable<ParsedRulesTestAuth>["actorAgent"]): ActorAgentContext | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const name = raw.trim();
    const handle = slugifyMentionHandle(name);
    return { id: `mcp_${handle}`, name, handle, kind: "coding" };
  }
  const name = raw.name.trim();
  const handle = slugifyMentionHandle(raw.handle ?? name);
  return { id: raw.id ?? `mcp_${handle}`, name, handle, kind: raw.kind ?? "coding" };
}

export interface DatabaseRulesMeta {
  orgId: string;
  databaseId: string;
  name: string;
}

export interface DatabaseRulesActivityInput {
  kind: InboxEventKind;
  title: string;
  body?: string | null;
  href?: string | null;
  details?: Record<string, InboxDetailValue>;
  forceUnreadForUserIds?: string[];
  nowIso?: string;
}

export interface DatabaseRulesDependencies {
  /** Durable Object SQLite & transaction primitives only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  /** Database metadata key/value setter (`rules_version`). */
  meta: { set(key: string, value: string): void };
  /** Index rebuild & audit log sub-stores. */
  indexRebuild: Pick<IndexRebuild, "resetSync">;
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow DatabaseDO metadata, auth/role, idempotency, record lookup, and activity callbacks. */
  getMetaSync(): DatabaseRulesMeta | null;
  assertOrg(auth: AuthContext): DatabaseRulesMeta;
  assertOwner(auth: AuthContext, action: string): AuthContext;
  hydrateAuth(auth: AuthContext): AuthContext;
  actorFromAuth(auth: AuthContext): AuditActor;
  getRecordSync(docPath: string): RecordEnvelope | null;
  canAccessCommentsPageSync?: CommentsPageAccessCheck;
  checkIdempotencySync<T>(auth: AuthContext, key: string, requestHash: string): T | null;
  saveIdempotencySync(auth: AuthContext, key: string, requestHash: string, response: unknown): void;
  startIndexRebuildSync(): void;
  emitActivity(meta: DatabaseRulesMeta, auth: AuthContext, input: DatabaseRulesActivityInput): Promise<void>;
  broadcastInvalidation?(areas: readonly DatabaseChangeArea[]): void;
}

/**
 * Security Rules (`_rules`), built-in `flamingo:comments` rules routing, rule evaluation helpers,
 * rules plan/apply/test, and security audit sub-store for `DatabaseDO`.
 */
export class DatabaseRulesStore {
  private cachedRules: { version: number; bundle: PreparedRulesBundle } | null = null;

  constructor(private readonly deps: DatabaseRulesDependencies) {}

  /* ----------------------------- Lifecycle ----------------------------- */

  /** Seed default Security Rules inside `DatabaseDO.initialize`'s transaction. */
  initializeSync(nowIso: string): void {
    this.deps.sql.exec(
      "INSERT OR IGNORE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, 1, ?)",
      serializeRulesBundle(defaultRulesBundle()), nowIso,
    );
  }

  /** Clear rule rows and drop the cached compiled rules when purging the database. */
  purgeSync(): void {
    this.deps.sql.exec("DELETE FROM _rules");
    this.cachedRules = null;
  }

  /** Drop the in-memory compiled rules cache (e.g. after checkpoint restore or superadmin SQL). */
  invalidateCache(): void {
    this.cachedRules = null;
  }

  private bindRules(compiled: CompiledRules, bypassOwners?: boolean): DatabaseRules {
    return new DatabaseRules(compiled, { get: (p) => this.deps.getRecordSync(p) }, bypassOwners === undefined ? undefined : { bypassOwners });
  }

  rulesForPath(path: string): DatabaseRules {
    if (isCommentsPath(path)) {
      return new CommentsDatabaseRules(
        compiledCommentsRules(),
        { get: (p) => this.deps.getRecordSync(p) },
        this.deps.canAccessCommentsPageSync,
      );
    }
    if (isLegacyExtPath(path)) return this.bindRules(compiledLegacyExtRules());
    return this.rules();
  }

  /* ----------------------------- Rules & Security Audit ----------------------------- */

  loadRulesSync(): { version: number; bundle: PreparedRulesBundle } {
    if (this.cachedRules) return this.cachedRules;
    const row = this.deps.sql
      .exec<{ bundle_json: string; version: number }>("SELECT bundle_json, version FROM _rules WHERE id = 1")
      .toArray()[0];
    if (!row) return { version: 1, bundle: defaultRulesBundle() };
    const prepared = prepareRulesBundle(JSON.parse(row.bundle_json));
    if (!prepared.ok) {
      throw new FlamingoError("INTERNAL_ERROR", "Stored database rules failed to compile.", {
        details: { diagnostics: prepared.diagnostics },
      });
    }
    this.cachedRules = { version: row.version, bundle: prepared.bundle };
    return this.cachedRules;
  }

  /** Serialized canonical rules bundle (for copy/template manifests). */
  loadRulesBundleSync(): DatabaseRulesBundle {
    return JSON.parse(serializeRulesBundle(this.loadRulesSync().bundle)) as DatabaseRulesBundle;
  }

  /** The active rules bound to this database's documents (for `get()` / `exists()`). */
  rules(): DatabaseRules {
    return this.bindRules(this.loadRulesSync().bundle.compiled);
  }

  activeRulesBundle(): ActiveRulesBundle {
    const { version, bundle } = this.loadRulesSync();
    return {
      version,
      rules: bundle.source,
      ast: bundle.compiled.ast,
      indexes: bundle.indexes,
      indexedFields: bundle.indexedFields,
      fullTextFields: bundle.fullTextFields,
      vectorFields: bundle.vectorFields,
    };
  }

  /** Only owners remove outside APIs and bindings (other built-in documents follow Security Rules). */
  assertReservedDeleteAllowed(hydrated: AuthContext, collectionPath: string): void {
    const what = OWNER_MANAGED_COLLECTIONS.get(collectionPath);
    if (what) this.deps.assertOwner(hydrated, `remove ${what} (${collectionPath})`);
  }

  /**
   * Ensure a caller replaying an idempotent write still holds readback (or current write)
   * authorization for the cached record envelope so revoked access cannot read back prior results.
   */
  assertIdempotentRecordReplayAllowedSync(
    rules: DatabaseRules,
    auth: AuthContext,
    hit: RecordEnvelope,
    method: "create" | "update",
    current: RecordEnvelope | null,
  ): void {
    const liveResource = current ?? hit;
    if (rules.authorize({ method: "get", path: hit.path, auth, resource: liveResource }).allowed) return;
    const writeAllowed = rules.authorize({
      method,
      path: hit.path,
      auth,
      resource: method === "create" ? null : liveResource,
      requestData: hit.data,
    }).allowed;
    if (!writeAllowed) rules.assertAllowed({ method: "get", path: hit.path, auth, resource: liveResource });
  }

  async rulesGet(auth: AuthContext): Promise<ActiveRulesBundle> {
    this.deps.assertOrg(auth);
    return this.activeRulesBundle();
  }

  async rulesPlan(auth: AuthContext, bundle: unknown): Promise<RulesPlanResult> {
    this.deps.assertOrg(auth);
    const prepared = prepareRulesBundle(bundle);
    if (!prepared.ok) {
      return { valid: false, diagnostics: prepared.diagnostics, indexCount: 0, indexedFieldCount: 0 };
    }
    return {
      valid: true,
      diagnostics: [],
      indexCount: prepared.bundle.indexes.length,
      indexedFieldCount: prepared.bundle.indexedFields.length,
    };
  }

  async rulesApply(auth: AuthContext, bundle: unknown, opts?: { idempotencyKey?: string }): Promise<RulesApplyResult> {
    this.deps.assertOrg(auth);
    this.deps.assertOwner(auth, "modify database rules");
    return this.installRules(auth, this.prepareRulesOrThrow(bundle), opts);
  }

  /**
   * Atomically update Security Rules source while preserving the database's current active index
   * configuration (`indexes`, `indexedFields`, `fullTextFields`, `vectorFields`). Runs in a single
   * SQLite transaction so concurrent index changes cannot be lost, and returns the resulting
   * `ActiveRulesBundle` in one RPC.
   */
  async rulesApplySource(auth: AuthContext, rulesSource: string): Promise<ActiveRulesBundle> {
    this.deps.assertOrg(auth);
    this.deps.assertOwner(auth, "modify database rules");
    const now = new Date().toISOString();
    const hydrated = this.deps.hydrateAuth(auth);
    const actor = this.deps.actorFromAuth(hydrated);
    let applied: { version: number; bundle: ActiveRulesBundle };
    try {
      applied = this.deps.transactionSync(() => {
        const cur = this.loadRulesSync();
        const next = this.prepareRulesOrThrow({
          rules: rulesSource,
          indexes: cur.bundle.indexes,
          indexedFields: cur.bundle.indexedFields,
          fullTextFields: cur.bundle.fullTextFields,
          vectorFields: cur.bundle.vectorFields,
        });
        const serialized = serializeRulesBundle(next);
        const nextVersion = cur.version + 1;
        this.deps.sql.exec(
          "INSERT OR REPLACE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, ?, ?)",
          serialized,
          nextVersion,
          now,
        );
        this.deps.meta.set("rules_version", String(nextVersion));
        bumpAccessResyncSeqSync(this.deps.sql);
        this.cachedRules = { version: nextVersion, bundle: next };

        if (indexSignature(cur.bundle) !== indexSignature(next)) this.deps.indexRebuild.resetSync();

        const dbMeta = this.deps.getMetaSync();
        this.deps.audit.recordSync({
          action: "rules.apply",
          resourceType: "rules",
          resourceId: dbMeta?.databaseId ?? "rules",
          resourceName: dbMeta?.name ?? null,
          actor,
          details: {
            version: nextVersion,
            indexesCount: next.indexes.length,
            indexedFieldsCount: next.indexedFields.length,
            fullTextFieldsCount: next.fullTextFields.length,
            vectorFieldsCount: next.vectorFields.length,
          },
          nowIso: now,
        });

        return { version: nextVersion, bundle: this.activeRulesBundle() };
      });
    } catch (err) {
      // The transaction rolled back; the in-memory rules must not outlive it.
      this.cachedRules = null;
      throw err;
    }
    await this.finalizeRulesApply(hydrated, applied.version, now);
    return applied.bundle;
  }

  /** Compile and install a rules bundle for an already-authorized owner (e.g. copy import). */
  async installRulesBundle(auth: AuthContext, bundle: unknown): Promise<RulesApplyResult> {
    return this.installRules(auth, this.prepareRulesOrThrow(bundle));
  }

  private prepareRulesOrThrow(bundle: unknown): PreparedRulesBundle {
    const prepared = prepareRulesBundle(bundle);
    if (!prepared.ok) {
      throw new FlamingoError(
        "INVALID_RULES",
        `Rules failed to compile: ${prepared.diagnostics.map(formatDiagnostic).join("; ")}`,
        { details: { diagnostics: prepared.diagnostics } },
      );
    }
    return prepared.bundle;
  }

  private async finalizeRulesApply(hydrated: AuthContext, version: number, now: string): Promise<void> {
    // The new rules are in force; rebuilding indexes for new field settings is separate work, so
    // it can never hold a rules change back. Until it completes, queries scan instead.
    this.deps.startIndexRebuildSync();
    this.deps.broadcastInvalidation?.(["rules", "audit"]);
    const meta = this.deps.getMetaSync();
    if (meta) {
      await this.deps.emitActivity(meta, hydrated, {
        kind: "rules.apply",
        title: `Applied Security Rules v${version}`,
        href: `/databases/${encodeURIComponent(meta.databaseId)}/rules`,
        details: { version },
        nowIso: now,
      });
    }
  }

  /**
   * Make `prepared` the active rules, then start re-indexing for its field settings. The caller
   * has checked that `auth` is an owner of this database.
   */
  private async installRules(
    auth: AuthContext,
    prepared: PreparedRulesBundle,
    opts?: { idempotencyKey?: string },
  ): Promise<RulesApplyResult> {
    const serialized = serializeRulesBundle(prepared);
    const reqHash = opts?.idempotencyKey ? await sha256Hex(serialized) : null;
    const now = new Date().toISOString();
    const hydrated = this.deps.hydrateAuth(auth);
    let result: { version: number };
    try {
      result = this.applyRulesBundleSync(
        hydrated, prepared, serialized, now, opts?.idempotencyKey ?? null, reqHash, this.deps.actorFromAuth(hydrated),
      );
    } catch (err) {
      // The transaction rolled back; the in-memory rules must not outlive it.
      this.cachedRules = null;
      throw err;
    }
    await this.finalizeRulesApply(hydrated, result.version, now);
    return result;
  }

  private applyRulesBundleSync(
    auth: AuthContext,
    next: PreparedRulesBundle,
    serialized: string,
    now: string,
    idempotencyKey: string | null,
    reqHash: string | null,
    actor?: AuditActor | null,
  ): { version: number } {
    return this.deps.transactionSync(() => {
      if (idempotencyKey && reqHash) {
        const hit = this.deps.checkIdempotencySync<{ version: number }>(auth, idempotencyKey, reqHash);
        if (hit) return hit;
      }
      const cur = this.loadRulesSync();
      const nextVersion = cur.version + 1;
      this.deps.sql.exec(
        "INSERT OR REPLACE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, ?, ?)",
        serialized, nextVersion, now,
      );
      this.deps.meta.set("rules_version", String(nextVersion));
      bumpAccessResyncSeqSync(this.deps.sql);
      this.cachedRules = { version: nextVersion, bundle: next };

      // New field settings change what may be indexed: no entry made under the old ones may
      // outlive this transaction (see IndexRebuild), and queries do not use the index until it is
      // rebuilt under the new ones.
      if (indexSignature(cur.bundle) !== indexSignature(next)) this.deps.indexRebuild.resetSync();

      if (actor) {
        const dbMeta = this.deps.getMetaSync();
        this.deps.audit.recordSync({
          action: "rules.apply", resourceType: "rules", resourceId: dbMeta?.databaseId ?? "rules", resourceName: dbMeta?.name ?? null, actor,
          details: {
            version: nextVersion, indexesCount: next.indexes.length, indexedFieldsCount: next.indexedFields.length,
            fullTextFieldsCount: next.fullTextFields.length, vectorFieldsCount: next.vectorFields.length,
          },
          nowIso: now,
        });
      }

      const result = { version: nextVersion };
      if (idempotencyKey && reqHash) this.deps.saveIdempotencySync(auth, idempotencyKey, reqHash, result);
      return result;
    });
  }

  /**
   * Simulate a request against the active rules (or a draft `rules` source) with a
   * synthetic caller and document, returning the decision and the evaluated `allow` trace.
   */
  async rulesTest(auth: AuthContext, rawInput: RulesTestInput): Promise<RulesTestResult> {
    const meta = this.deps.assertOrg(auth);
    // Simulations read real documents through get()/exists() for any caller identity, with any
    // draft rules: only those who can already read everything may run them.
    this.deps.assertOwner(auth, "simulate Security Rules");
    const parsed = RulesTestInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      throw new FlamingoError("INVALID_QUERY", `Invalid rules_test input: ${msg}`);
    }
    const input = parsed.data;
    const docPath = parseDocumentPath(input.path).documentPath;
    let compiled = this.loadRulesSync().bundle.compiled;
    if (input.rules !== undefined) {
      const draft = prepareRulesBundle({ rules: input.rules });
      if (!draft.ok) return { allowed: false, bypass: null, evaluations: [], diagnostics: draft.diagnostics };
      compiled = draft.bundle.compiled;
    }
    const rules = this.bindRules(compiled);
    const simulated = this.buildSimulatedAuth(meta.orgId, auth, input.auth);
    const now = new Date();
    const nowIso = now.toISOString();
    const resource = input.resource
      ? {
          id: parseDocumentPath(docPath).id,
          path: docPath,
          data: input.resource.data,
          ownerId: input.resource.ownerId ?? null,
          sessionId: input.resource.sessionId ?? null,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        }
      : null;
    const result = rules.authorize({
      method: input.method,
      path: docPath,
      auth: simulated,
      resource,
      requestData: input.requestData ?? null,
      time: now,
      trace: true,
    });
    return { ...result, diagnostics: [] };
  }

  private buildSimulatedAuth(orgId: string, auth: AuthContext, inputAuth: ParsedRulesTestAuth): AuthContext {
    if (inputAuth === undefined) return this.deps.hydrateAuth(auth);
    const actorAgent = buildSimulatedActorAgent(inputAuth.actorAgent);
    const leads = new Set(inputAuth.teamLeads);
    const slugs = new Set([...(inputAuth.teams ?? []), ...leads]);
    return {
      orgId,
      principalType: inputAuth.principalType,
      uid: inputAuth.uid,
      issuer: null,
      member: { id: `mem_${orgId}:${inputAuth.uid}`, roles: inputAuth.roles, dbGrants: ["*"] },
      dbRoles: inputAuth.dbRoles ?? [],
      teams: [...slugs].map((slug) => ({ id: `simulated:${slug}`, slug, role: leads.has(slug) ? "lead" : "member" })),
      isGuest: inputAuth.isGuest ?? false,
      agent:
        inputAuth.principalType === "agent"
          ? {
              id: inputAuth.uid,
              kind: actorAgent?.kind ?? "runtime",
              scopes: [],
              ...(actorAgent ? { name: actorAgent.name, handle: actorAgent.handle } : {}),
            }
          : null,
      actorAgent,
      session: inputAuth.session,
      claims:
        inputAuth.displayName && inputAuth.claims.name === undefined
          ? { name: inputAuth.displayName, ...inputAuth.claims }
          : inputAuth.claims,
      scopes: [],
    };
  }

  async securityAudit(auth: AuthContext): Promise<SecurityAuditReport> {
    this.deps.assertOrg(auth);
    return runSecurityAudit(this.loadRulesSync().bundle.source);
  }
}
