import {
  SiteRulesBundleSchema,
  RulesSourceSchema,
  FlamingoError,
  isGenericAgentDisplayName,
  type AllowEvaluation,
  type AuthContext,
  type OrderByClause,
  type QueryWhere,
  type RecordEnvelope,
  type RuleMethod,
  type RulesDiagnostic,
  type RulesSourcePos,
  type IndexedFieldsSpec,
  type CompositeIndexSpec,
  type FullTextFieldsSpec,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import {
  compileRules,
  documentRulesPath,
  evaluateListForSpan,
  evaluateRules,
  type CompiledRules,
  type RulesDecision,
} from "./engine.ts";
import { DEFAULT_RULES_SOURCE, defaultRules } from "./defaults.ts";
import { documentsNamedIn, type QuerySpan } from "./span-paths.ts";
import { DocumentAccess, UNKNOWN_SEGMENT, type DocumentReader } from "./evaluate.ts";
import { indexedFieldsDiagnostics } from "../indexing.ts";
import { orderedIndexDiagnostics } from "../ordered-index.ts";
import { buildQueryProbeResources } from "./query-probe.ts";
import { RulesEvalError, RulesMap, RulesTimestamp, fromJson, type RulesPath, type RulesValue } from "./values.ts";

/**
 * The path that stands for whichever document a query of the collection may find: a rule that needs to
 * know its ID cannot allow it.
 */
export function anyDocumentIn(collectionPath: string): string {
  return `${collectionPath}/${UNKNOWN_SEGMENT}`;
}

/**
 * Binds the generic rules engine to Flamingo: `AuthContext` → `request.auth`,
 * `RecordEnvelope` → `resource`, database lookups for `get()`/`exists()`,
 * the owner bypass, and "rules are not filters" query semantics.
 */

/**
 * Roles that act as the database's owner: its `owner`s, and the organization's `admin`s, who own
 * every database in it.
 */
const OWNER_ROLES = new Set(["admin", "owner"]);

/** Whether any of `roles` acts as the database's owner. */
export function holdsOwnerRole(roles: Iterable<string>): boolean {
  for (const role of roles) if (OWNER_ROLES.has(role)) return true;
  return false;
}

/** Team claims come only from the authenticated membership snapshot, never from IdP claims. */
export function teamClaims(auth: AuthContext) {
  const teams = auth.teams ?? auth.member?.teams ?? [];
  return {
    teams: teams.map((team) => team.slug),
    team_leads: teams.filter((team) => team.role === "lead").map((team) => team.slug),
    is_guest: auth.isGuest ?? auth.member?.isGuest ?? false,
  };
}

export function getEffectiveRoles(auth: AuthContext): string[] {
  const combined = auth.roleSimulation
    ? [...new Set(auth.roleSimulation.roles)]
    : [...new Set([...(auth.member?.roles ?? []), ...(auth.siteRoles ?? [])])];
  if (!auth.enforceRules) return combined;
  const filtered = combined.filter((r) => !OWNER_ROLES.has(r));
  return filtered.length > 0 ? filtered : ["member"];
}

/**
 * Whether the caller is a signed-in member of the target organization (or a service principal).
 * Enforced unconditionally before Security Rules are evaluated: unauthenticated callers and
 * non-members can never access any database, document, API, or hosted site.
 */
export function isAuthenticatedOrgMember(auth: AuthContext): boolean {
  if (!auth.uid || (auth.principalType as string) === "anonymous") return false;
  return auth.principalType === "service" || auth.member !== null;
}

/**
 * Whether the caller acts as the database's owner, and so bypasses Security Rules (trusted server
 * access): its owners, organization admins, service principals and stored bindings. A binding is
 * server code the database's owners installed, like a service key: Security Rules govern direct
 * access from outside, never what a binding does for its caller.
 */
export function isDatabaseOwner(auth: AuthContext): boolean {
  if (!isAuthenticatedOrgMember(auth)) return false;
  if (auth.bindingId) return true;
  if (auth.enforceRules) return false;
  if (!auth.roleSimulation && auth.principalType === "service") return true;
  return holdsOwnerRole(getEffectiveRoles(auth));
}

/** The caller's display name from its verified claims (`name`, `preferred_username` or `email`), or `null`. */
export function authDisplayName(auth: Pick<AuthContext, "claims">): string | null {
  return (
    (typeof auth.claims.name === "string" && auth.claims.name.trim()) ||
    (typeof auth.claims.preferred_username === "string" && auth.claims.preferred_username.trim()) ||
    (typeof auth.claims.email === "string" && auth.claims.email.trim()) ||
    null
  );
}

/**
 * `request.auth`: `{ uid, token: { ...verifiedClaims, flamingo: { principal_type, org_id, org_member, roles, agent, session } } }`
 * for signed-in organization members (`null` otherwise, though non-members are denied before rules run).
 * The `flamingo` claim namespace is server-controlled and always overrides an incoming claim of that name.
 */
export function authToRulesValue(auth: AuthContext): RulesValue {
  if (!isAuthenticatedOrgMember(auth)) return null;
  const claimName = authDisplayName(auth);
  const agentName = auth.agent?.name ?? null;
  const actorAgent = auth.actorAgent
    ? {
        id: auth.actorAgent.id,
        name: auth.actorAgent.name ?? null,
        handle: auth.actorAgent.handle ?? null,
        kind: auth.actorAgent.kind,
      }
    : auth.agent
      ? {
          id: auth.agent.id,
          name: agentName,
          handle: auth.agent.handle ?? null,
          kind: auth.agent.kind,
        }
      : null;
  const isOwner = isDatabaseOwner(auth);
  const flamingo = RulesMap.of({
    principal_type: auth.principalType,
    org_id: auth.orgId,
    org_member: auth.member !== null,
    roles: getEffectiveRoles(auth),
    ...teamClaims(auth),
    is_owner: isOwner,
    surface: auth.surface ?? null,
    display_name: claimName,
    agent: auth.agent
      ? RulesMap.of({
          id: auth.agent.id,
          kind: auth.agent.kind,
          scopes: [...auth.agent.scopes],
          name: agentName,
          handle: auth.agent.handle ?? null,
          named: !isGenericAgentDisplayName(agentName),
        })
      : null,
    actor_agent: actorAgent
      ? RulesMap.of({
          id: actorAgent.id,
          name: actorAgent.name,
          handle: actorAgent.handle,
          kind: actorAgent.kind,
          named: !isGenericAgentDisplayName(actorAgent.name),
        })
      : null,
    session: auth.session
      ? RulesMap.of({
          id: auth.session.id,
          agent_id: auth.session.agentId,
          participants: [...auth.session.participants],
          status: auth.session.status,
        })
      : null,
  });
  const claims = fromJson(auth.claims ?? {});
  const claimEntries = claims instanceof RulesMap ? [...claims.entries].filter(([k]) => k !== "flamingo") : [];
  return RulesMap.of({
    uid: auth.uid,
    token: new RulesMap([...claimEntries, ["flamingo", flamingo]]),
  });
}

/** The minimal document shape exposed as `resource` / `request.resource`. */
export type RulesDocument = Pick<RecordEnvelope, "id" | "path" | "data" | "ownerId" | "sessionId"> &
  Partial<Pick<RecordEnvelope, "version" | "createdAt" | "updatedAt">>;

/**
 * `resource`: `{ data, id, __name__, flamingo: { owner_id, session_id, version, create_time, update_time } }`.
 * `flamingo.*` carries server-stamped, unforgeable metadata.
 */
export function documentToRulesValue(doc: RulesDocument): RulesMap {
  const timestamp = (iso: string | undefined) => (iso ? RulesTimestamp.fromIso(iso) : null);
  return RulesMap.of({
    data: fromJson(doc.data),
    id: doc.id,
    __name__: documentRulesPath(doc.path),
    flamingo: RulesMap.of({
      owner_id: doc.ownerId,
      session_id: doc.sessionId,
      version: doc.version === undefined ? null : BigInt(doc.version),
      create_time: timestamp(doc.createdAt),
      update_time: timestamp(doc.updatedAt),
    }),
  });
}

/** Reads documents of the current database for `get()` / `exists()`. */
export interface DocumentSource {
  get(docPath: string): RulesDocument | null;
}

export interface AuthorizeInput {
  method: RuleMethod;
  /** Document path, e.g. `users/usr_1/notes/n1`. */
  path: string;
  auth: AuthContext;
  /** Stored document (`resource`), `null` if it does not exist. */
  resource: RulesDocument | null;
  /** Document data after a create/update (`request.resource.data`). */
  requestData?: Record<string, unknown> | null;
  query?: { limit?: number; orderBy?: OrderByClause[]; where?: QueryWhere };
  time?: Date;
  /** When true (used by `rules_test`), attach failing sub-condition/function checks to evaluations. */
  trace?: boolean;
  /** Pre-batch snapshots for paths mutated in the same atomic batch (read by `get()`/`exists()`). */
  batchBefore?: ReadonlyMap<string, RulesDocument | null>;
  /** Post-batch images for every path mutated in the same atomic batch (read by `getAfter()`/`existsAfter()`). */
  batchAfter?: ReadonlyMap<string, RulesDocument | null>;
  /** Optional observer invoked for every document path read via `get()`/`exists()`. */
  onRead?: (docPath: string) => void;
}

export interface AuthorizeResult {
  allowed: boolean;
  bypass: "owner" | null;
  evaluations: AllowEvaluation[];
}

/** Rules of one database, ready to authorize requests. */
export class DatabaseRules {
  readonly compiled: CompiledRules;
  private readonly documents: DocumentSource;
  private readonly bypassOwners: boolean;

  constructor(compiled: CompiledRules, documents: DocumentSource, opts?: { bypassOwners?: boolean }) {
    this.compiled = compiled;
    this.documents = documents;
    this.bypassOwners = opts?.bypassOwners ?? true;
  }

  authorize(input: AuthorizeInput): AuthorizeResult {
    if (!isAuthenticatedOrgMember(input.auth)) {
      return { allowed: false, bypass: null, evaluations: [] };
    }
    if (this.bypassOwners && isDatabaseOwner(input.auth)) {
      return { allowed: true, bypass: "owner", evaluations: [] };
    }
    const decision = this.evaluate(input);
    return { allowed: decision.allowed, bypass: null, evaluations: decision.evaluations };
  }

  /** Throw a self-healing `RULE_DENIED` when the request is not allowed. */
  assertAllowed(input: AuthorizeInput): void {
    const result = this.authorize(input);
    if (!result.allowed) throw ruleDenied(input, result.evaluations);
  }

  /**
   * Rules are not filters: a query is statically proven from the caller's auth, `request.query`,
   * and exact equality constraints in `where` BEFORE inspecting stored documents, so authorization
   * never leaks whether hidden documents exist or match. After the static proof passes, every
   * matched document is also checked against `allow list` as defense-in-depth.
   */
  assertQueryAllowed(input: {
    auth: AuthContext;
    /** What denials name: the collection path, collection-group ID, or subtree prefix queried. */
    scope: string;
    /** The single collection queried, if any. */
    collectionPath: string | null;
    /** For collection-group and subtree queries: what they span. */
    span?: QuerySpan;
    documents: readonly RulesDocument[];
    query: AuthorizeInput["query"];
    onRead?: (docPath: string) => void;
  }): void {
    if (!isAuthenticatedOrgMember(input.auth)) {
      throw ruleDenied({ method: "list", path: input.scope, auth: input.auth }, []);
    }
    if (this.bypassOwners && isDatabaseOwner(input.auth)) return;
    const rulesNotFiltersHint =
      "Rules are not filters: constrain the query (e.g. with a `where` filter) so every matching document satisfies `allow list`, then retry.";
    // Denials name the queried collection, never the offending document: its ID may be private.
    const denied = (path: string, evaluations: AllowEvaluation[], hint?: string) =>
      ruleDenied(
        { method: "list", path, auth: input.auth },
        evaluations.map(withoutErrorText),
        hint ? { hint } : undefined,
      );
    // One request: static probes and every matched document share the get()/exists() budget and cache.
    const access = new DocumentAccess();
    const now = new Date();
    const authValue = authToRulesValue(input.auth);
    const queryValue = rulesQuery(input.query);
    const timeValue = RulesTimestamp.fromMillis(now.getTime());
    const probes = buildQueryProbeResources(input.query?.where, input.collectionPath);

    // 1. Static proof FIRST (independent of whether any documents exist or match):
    //    every probe combination derived from `where` must evaluate to `allowed: true`.
    if (input.collectionPath !== null) {
      const { collectionPath } = input;
      const anyId = [UNKNOWN_SEGMENT, ...documentsNamedIn(this.compiled.ast.matches, collectionPath)];
      for (const { resource, id } of probes.flatMap(({ resource, docId }) => (docId ? [docId] : anyId).map((id) => ({ resource, id })))) {
        const probePath = `${collectionPath}/${id}`;
        const decision = evaluateRules(
          this.compiled,
          {
            method: "list",
            path: probePath,
            auth: authValue,
            resource,
            requestResource: null,
            time: timeValue,
            query: queryValue,
          },
          this.reader(probePath, "list", null, { onRead: input.onRead }),
          access,
        );
        if (!decision.allowed) {
          throw denied(
            input.scope,
            decision.evaluations,
            decision.evaluations.length > 0 ? rulesNotFiltersHint : undefined,
          );
        }
      }
    } else {
      const span = input.span ?? { kind: "subtree", prefix: "*" };
      const reader = this.reader(null, null, null, { onRead: input.onRead });
      for (const probe of probes) {
        const decision = evaluateListForSpan(
          this.compiled,
          span,
          { auth: authValue, resource: probe.resource, time: timeValue, query: queryValue },
          reader,
          access,
        );
        if (!decision.allowed) {
          throw denied(
            input.scope,
            decision.evaluations,
            decision.evaluations.length > 0 ? rulesNotFiltersHint : undefined,
          );
        }
      }
    }

    // 2. Defense-in-depth: also verify every matched document against `allow list`.
    this.checkQueryDocumentsAllowed(input, access, now);
  }

  /**
   * Defense-in-depth check of matched query documents only, without re-running the static query
   * probes already proven by `assertQueryAllowed` before scanning storage.
   */
  assertQueryDocumentsAllowed(input: {
    auth: AuthContext;
    /** What denials name: the collection path, collection-group ID, or subtree prefix queried. */
    scope: string;
    documents: readonly RulesDocument[];
    query: AuthorizeInput["query"];
    onRead?: (docPath: string) => void;
  }): void {
    if (!isAuthenticatedOrgMember(input.auth)) {
      throw ruleDenied({ method: "list", path: input.scope, auth: input.auth }, []);
    }
    if (this.bypassOwners && isDatabaseOwner(input.auth)) return;
    if (input.documents.length === 0) return;
    this.checkQueryDocumentsAllowed(input, new DocumentAccess(), new Date());
  }

  private checkQueryDocumentsAllowed(
    input: {
      auth: AuthContext;
      scope: string;
      documents: readonly RulesDocument[];
      query: AuthorizeInput["query"];
      onRead?: (docPath: string) => void;
    },
    access: DocumentAccess,
    now: Date,
  ): void {
    const rulesNotFiltersHint =
      "Rules are not filters: constrain the query (e.g. with a `where` filter) so every matching document satisfies `allow list`, then retry.";
    for (const doc of input.documents) {
      const decision = this.evaluate(
        { method: "list", path: doc.path, auth: input.auth, resource: doc, query: input.query, time: now, onRead: input.onRead },
        access,
      );
      if (!decision.allowed) {
        throw ruleDenied(
          { method: "list", path: input.scope, auth: input.auth },
          decision.evaluations.map(withoutErrorText),
          { hint: rulesNotFiltersHint },
        );
      }
    }
  }

  private evaluate(input: AuthorizeInput, access?: DocumentAccess): RulesDecision {
    const time = RulesTimestamp.fromMillis((input.time ?? new Date()).getTime());
    const requestResource =
      input.method === "create" || input.method === "update"
        ? documentToRulesValue(
            {
              id: input.path.split("/").at(-1)!,
              path: input.path,
              data: input.requestData ?? {},
              ownerId: input.resource ? input.resource.ownerId : input.auth.uid,
              sessionId: input.resource ? input.resource.sessionId : (input.auth.session?.id ?? null),
              version: input.resource?.version !== undefined ? input.resource.version + 1 : 1,
              createdAt: input.resource?.createdAt ?? input.time?.toISOString(),
              updatedAt: input.time?.toISOString(),
            })
        : null;
    const query = input.method === "list" ? rulesQuery(input.query) : undefined;
    const reader = this.reader(input.path, input.method, requestResource, {
      batchBefore: input.batchBefore,
      batchAfter: input.batchAfter,
      onRead: input.onRead,
    });

    return evaluateRules(
      this.compiled,
      {
        method: input.method,
        path: input.path,
        auth: authToRulesValue(input.auth),
        resource: input.resource ? documentToRulesValue(input.resource) : null,
        requestResource,
        time,
        ...(query ? { query } : {}),
      },
      reader,
      access,
      { trace: input.trace === true },
    );
  }

  /**
   * Reads documents for `get()`/`exists()` and `getAfter()`/`existsAfter()`:
   * - `after === true` sees the full post-batch state (`batchAfter`) or this request's own write.
   * - `after === false` sees the pre-batch state (`batchBefore`) or current storage.
   */
  private reader(
    path: string | null,
    method: RuleMethod | null,
    requestResource: RulesValue,
    opts?: {
      batchBefore?: ReadonlyMap<string, RulesDocument | null>;
      batchAfter?: ReadonlyMap<string, RulesDocument | null>;
      onRead?: (docPath: string) => void;
    },
  ): DocumentReader {
    return {
      read: (target: RulesPath, after: boolean, pos: RulesSourcePos | undefined) => {
        const docPath = this.toDocumentPath(target, pos);
        opts?.onRead?.(docPath);
        if (after) {
          if (opts?.batchAfter?.has(docPath)) {
            const staged = opts.batchAfter.get(docPath);
            return staged ? documentToRulesValue(staged) : null;
          }
          if (docPath === path) {
            if (method === "delete") return null;
            if (requestResource) return requestResource;
          }
        } else if (opts?.batchBefore?.has(docPath)) {
          const orig = opts.batchBefore.get(docPath);
          return orig ? documentToRulesValue(orig) : null;
        }
        const doc = this.documents.get(docPath);
        return doc ? documentToRulesValue(doc) : null;
      },
    };
  }

  private toDocumentPath(path: RulesPath, pos: RulesSourcePos | undefined): string {
    if (path.segments.length === 0 || path.segments.length % 2 !== 0) {
      throw new RulesEvalError(`'${path.toString()}' is not a document path (/collection/docId/...)`, pos);
    }
    return path.segments.join("/");
  }

}

/** `request.query` for a `list` request. */
function rulesQuery(query: AuthorizeInput["query"]): RulesValue {
  return RulesMap.of({
    limit: query?.limit === undefined ? null : BigInt(query.limit),
    offset: 0n,
    orderBy: new RulesMap((query?.orderBy ?? []).map((o) => [o.field, o.dir] as [string, RulesValue])),
  });
}

/** Evaluation errors can quote paths built from the denied document; query denials omit them. */
function withoutErrorText({ match, methods, line, column, result, default: isDefault }: AllowEvaluation): AllowEvaluation {
  return { match, methods, ...(line !== undefined ? { line, column } : {}), result, ...(isDefault ? { default: true } : {}) };
}

function ruleDenied(
  input: Pick<AuthorizeInput, "method" | "path" | "auth">,
  evaluations: AllowEvaluation[],
  opts?: { hint?: string },
): FlamingoError {
  const isOrgMember = isAuthenticatedOrgMember(input.auth);
  const reason = !isOrgMember
    ? "a signed-in member of this organization is required"
    : evaluations.length === 0
      ? `no 'allow ${input.method}' statement matches '${input.path}'`
      : evaluations.every((evaluation) => evaluation.default)
        ? "no rule is about it, and then only the site's editors and owners may write"
        : `no 'allow ${input.method}' condition evaluated to true`;
  return new FlamingoError("RULE_DENIED", `Operation '${input.method}' on '${input.path}' denied by rules: ${reason}.`, {
    details: {
      path: input.path,
      method: input.method,
      // Rule traces are diagnostics for signed-in org members only.
      ...(isOrgMember ? { evaluations } : {}),
    },
    ...(opts?.hint ? { hint: opts.hint } : {}),
  });
}

/* ----------------------------- Bundles ----------------------------- */

/** A validated rules bundle: canonical source, its compiled form, and index settings. */
export interface PreparedRulesBundle {
  source: string;
  compiled: CompiledRules;
  indexes: CompositeIndexSpec[];
  indexedFields: IndexedFieldsSpec[];
  fullTextFields: FullTextFieldsSpec[];
  vectorFields: VectorFieldsSpec[];
  /** Whether the default rules hold where `source` says nothing. */
  defaults: boolean;
  /** Whether they do so for `invoke` too. */
  invokeDefault: boolean;
}

export type PrepareRulesResult =
  | { ok: true; bundle: PreparedRulesBundle }
  | { ok: false; diagnostics: RulesDiagnostic[] };

/**
 * Validate a rules bundle (`rules` source text plus index settings).
 */
export function prepareRulesBundle(raw: unknown): PrepareRulesResult {
  const parsed = SiteRulesBundleSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      diagnostics: parsed.error.issues.map((issue) => ({
        message: `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`,
      })),
    };
  }
  const source = parsed.data.rules;
  const sized = RulesSourceSchema.safeParse(source);
  if (!sized.success) return { ok: false, diagnostics: sized.error.issues.map((issue) => ({ message: issue.message })) };
  const { defaults, invokeDefault } = parsed.data;
  const compiled = compileRules(source, { defaults: defaults ? defaultRules({ invoke: invokeDefault }) : null });
  if (!compiled.ok) return { ok: false, diagnostics: compiled.diagnostics };
  const fieldDiagnostics = [
    ...indexedFieldsDiagnostics(parsed.data.indexedFields, parsed.data.vectorFields),
    ...orderedIndexDiagnostics(parsed.data.indexes, parsed.data.vectorFields),
  ];
  if (fieldDiagnostics.length > 0) return { ok: false, diagnostics: fieldDiagnostics };
  return {
    ok: true,
    bundle: {
      source,
      compiled: compiled.rules,
      indexes: parsed.data.indexes,
      indexedFields: parsed.data.indexedFields,
      fullTextFields: parsed.data.fullTextFields,
      vectorFields: parsed.data.vectorFields,
      defaults,
      invokeDefault,
    },
  };
}

/** What a site without rules of its own has: the default rules, spelled out. */
export function defaultRulesBundle(): PreparedRulesBundle {
  const result = prepareRulesBundle({ rules: DEFAULT_RULES_SOURCE });
  if (!result.ok) throw new Error(`Default rules failed to compile: ${JSON.stringify(result.diagnostics)}`);
  return result.bundle;
}
