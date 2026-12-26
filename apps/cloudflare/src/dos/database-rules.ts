import {
  FlamingoError,
  isCommentsPath,
  normalizePath,
  parseCollectionPath,
  parseDocumentPath,
  RulesTestInputSchema,
  slugifyMentionHandle,
  validateDocumentId,
  type ActiveRulesBundle,
  type ActorAgentContext,
  type AuditActor,
  type AuthContext,
  type SiteRulesBundle,
  type RecordEnvelope,
  type RuleMethod,
  type RulesTestInput,
  type RulesTestResult,
  type SecurityAuditReport,
} from "@flamingo/protocol";
import {
  anyDocumentIn,
  compiledCommentsRules,
  DatabaseRules,
  defaultRulesBundle,
  isDatabaseOwner,
  prepareRulesBundle,
  usableIndexes,
  runSecurityAudit,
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

class CommentsDatabaseRules extends DatabaseRules {
  private readonly trusted: DatabaseRules;

  constructor(
    compiled: CompiledRules,
    documents: { get(docPath: string): RulesDocument | null },
  ) {
    super(compiled, documents, { bypassOwners: false });
    this.trusted = new DatabaseRules(compiled, documents, { bypassOwners: true });
  }

  override authorize(input: AuthorizeInput): AuthorizeResult {
    if (hasTrustedRulesBypass(input.auth)) {
      return this.trusted.authorize(input);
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

  override assertQueryDocumentsAllowed(
    input: Parameters<DatabaseRules["assertQueryDocumentsAllowed"]>[0],
  ): void {
    if (hasTrustedRulesBypass(input.auth)) {
      this.trusted.assertQueryDocumentsAllowed(input);
      return;
    }
    super.assertQueryDocumentsAllowed(input);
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
    defaults: bundle.defaults,
    invokeDefault: bundle.invokeDefault,
  });
}

/**
 * `next`, but with the defaults of `current` if the rules are the same: a push that is about something
 * else opens nothing that rules from before a default keep closed.
 */
function keepingClosed(current: PreparedRulesBundle, next: PreparedRulesBundle): PreparedRulesBundle {
  if (current.source !== next.source) return next;
  const { defaults, invokeDefault, compiled } = current;
  return { ...next, defaults, invokeDefault, compiled };
}

/** What a simulated request is about: a document, an API or a binding, or for `list` a collection, as queries name it. */
function simulatedDocument(method: RuleMethod, rawPath: string): { path: string; id: string } {
  const path = normalizePath(rawPath);
  const callable = /^flamingo:(?:apis|bindings)\/([^/]+)$/.exec(path);
  if (callable) {
    validateDocumentId(callable[1]!);
    return { path, id: callable[1]! };
  }
  if (method === "list" && path.split("/").length % 2 === 1) {
    const anyDocument = anyDocumentIn(parseCollectionPath(path).collectionPath);
    return { path: anyDocument, id: anyDocument.slice(anyDocument.lastIndexOf("/") + 1) };
  }
  const { documentPath, id } = parseDocumentPath(path);
  return { path: documentPath, id };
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

export interface DatabaseRulesDependencies {
  /** Durable Object SQLite primitive only (never full ctx or DatabaseDO). */
  sql: SqlStorage;
  /** Database metadata key/value setter (`rules_version`). */
  meta: { set(key: string, value: string): void };
  /** Index rebuild & audit log sub-stores. */
  indexRebuild: Pick<IndexRebuild, "resetSync">;
  audit: Pick<AuditLogStore, "recordSync">;
  /** Narrow DatabaseDO metadata, auth/role, and record lookup callbacks. */
  getMetaSync(): DatabaseRulesMeta | null;
  assertOrg(auth: AuthContext): DatabaseRulesMeta;
  assertOwner(auth: AuthContext, action: string): AuthContext;
  hydrateAuth(auth: AuthContext): AuthContext;
  getRecordSync(docPath: string): RecordEnvelope | null;
  /** Rules paths of the site's outside APIs and stored bindings. */
  invocablePathsSync(): string[];
}

/**
 * Derived Security Rules (`_rules`, activated exclusively from Git `flamingo.rules` + `flamingo.jsonc`),
 * built-in `flamingo:comments` rules routing, rule evaluation helpers, `rulesTest`, and `securityAudit`
 * sub-store for `DatabaseDO`.
 */
export class DatabaseRulesStore {
  private cachedRules: { version: number; bundle: PreparedRulesBundle } | null = null;

  constructor(private readonly deps: DatabaseRulesDependencies) {}

  /* ----------------------------- Lifecycle ----------------------------- */

  /** Seed default Security Rules inside `DatabaseDO.initialize`'s transaction. */
  initializeSync(nowIso: string): void {
    this.deps.sql.exec(
      "INSERT OR IGNORE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, 1, ?)",
      serializeRulesBundle(defaultRulesBundle()),
      nowIso,
    );
  }

  /** Clear rule rows and drop the cached compiled rules when purging the database. */
  purgeSync(): void {
    this.deps.sql.exec("DELETE FROM _rules");
    this.cachedRules = null;
  }

  /** Drop the in-memory compiled rules cache (e.g. after rollback or superadmin SQL). */
  invalidateCache(): void {
    this.cachedRules = null;
  }

  private bindRules(compiled: CompiledRules, bypassOwners?: boolean): DatabaseRules {
    return new DatabaseRules(
      compiled,
      { get: (p) => this.deps.getRecordSync(p) },
      bypassOwners === undefined ? undefined : { bypassOwners },
    );
  }

  rulesForPath(path: string): DatabaseRules {
    if (isCommentsPath(path)) {
      return new CommentsDatabaseRules(compiledCommentsRules(), {
        get: (p) => this.deps.getRecordSync(p),
      });
    }
    return this.rules();
  }

  /* ----------------------------- Git Activation ----------------------------- */

  /**
   * Atomically activate a pre-validated rules + index bundle from Git inside the caller's
   * `transactionSync()`. Bumps `rules_version` and `access_resync_seq`, resets index rebuild
   * state when `indexSignature` changed, and records an audit entry. Rules from before a default
   * keep their meaning until a push changes them.
   */
  activateFromGitSync(
    pushed: PreparedRulesBundle,
    actor: AuditActor,
    nowIso: string,
  ): { version: number; changed: boolean; indexSignatureChanged: boolean } {
    const cur = this.loadRulesSync();
    const next = keepingClosed(cur.bundle, pushed);
    const curSerialized = serializeRulesBundle(cur.bundle);
    const nextSerialized = serializeRulesBundle(next);
    if (curSerialized === nextSerialized) {
      return { version: cur.version, changed: false, indexSignatureChanged: false };
    }
    const nextVersion = cur.version + 1;
    const indexSignatureChanged = indexSignature(cur.bundle) !== indexSignature(next);
    this.deps.sql.exec(
      "INSERT OR REPLACE INTO _rules (id, bundle_json, version, updated_at) VALUES (1, ?, ?, ?)",
      nextSerialized,
      nextVersion,
      nowIso,
    );
    this.deps.meta.set("rules_version", String(nextVersion));
    bumpAccessResyncSeqSync(this.deps.sql);
    this.cachedRules = { version: nextVersion, bundle: next };

    if (indexSignatureChanged) {
      this.deps.indexRebuild.resetSync();
    }

    const dbMeta = this.deps.getMetaSync();
    this.deps.audit.recordSync({
      action: "rules.apply",
      resourceType: "rules",
      resourceId: dbMeta?.databaseId ?? "rules",
      resourceName: dbMeta?.name ?? null,
      actor,
      details: {
        version: nextVersion,
        source: "git",
        indexesCount: next.indexes.length,
        indexedFieldsCount: next.indexedFields.length,
        fullTextFieldsCount: next.fullTextFields.length,
        vectorFieldsCount: next.vectorFields.length,
      },
      nowIso,
    });

    return { version: nextVersion, changed: true, indexSignatureChanged };
  }

  /* ----------------------------- Rules & Security Audit ----------------------------- */

  loadRulesSync(): { version: number; bundle: PreparedRulesBundle } {
    if (this.cachedRules) return this.cachedRules;
    const row = this.deps.sql
      .exec<{ bundle_json: string; version: number }>("SELECT bundle_json, version FROM _rules WHERE id = 1")
      .toArray()[0];
    if (!row) return { version: 1, bundle: defaultRulesBundle() };
    const stored = JSON.parse(row.bundle_json) as SiteRulesBundle;
    // Rules stored before there was a default do not say so: what they leave out stays closed.
    const { defaults = false, invokeDefault = false } = stored;
    // Indexes were once stored without being used, or checked for being usable.
    const prepared = prepareRulesBundle({ ...stored, defaults, invokeDefault, indexes: usableIndexes(stored.indexes ?? [], stored.vectorFields ?? []) });
    if (!prepared.ok) {
      throw new FlamingoError("INTERNAL_ERROR", "Stored database rules failed to compile.", {
        details: { diagnostics: prepared.diagnostics },
      });
    }
    this.cachedRules = { version: row.version, bundle: prepared.bundle };
    return this.cachedRules;
  }

  /** Serialized canonical rules bundle (for copy/template manifests). */
  loadRulesBundleSync(): SiteRulesBundle {
    return JSON.parse(serializeRulesBundle(this.loadRulesSync().bundle)) as SiteRulesBundle;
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
      defaults: bundle.defaults,
      invokeDefault: bundle.invokeDefault,
    };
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
    const { path: docPath, id: docId } = simulatedDocument(input.method, input.path);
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
          id: docId,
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
      member: { id: `mem_${orgId}:${inputAuth.uid}`, roles: inputAuth.roles, siteGrants: ["*"] },
      siteRoles: inputAuth.siteRoles ?? [],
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
    const { source, defaults, invokeDefault } = this.loadRulesSync().bundle;
    return runSecurityAudit(source, { defaults, invokeDefault, invocable: this.deps.invocablePathsSync() });
  }
}
