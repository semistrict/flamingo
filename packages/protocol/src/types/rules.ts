import { z } from "zod";
import { TeamSlugSchema } from "../teams.ts";
import { RuleMethodSchema, type AllowMethod, type RulesetAst } from "../rules-ast.ts";

/* ----------------------------- Rules, Indexes & Audit ----------------------------- */

/** Maximum size of a rules source file. */
const MAX_RULES_SOURCE_BYTES = 256 * 1024;

const CompositeIndexFieldSchema = z.object({
  field: z.string().min(1),
  dir: z.enum(["asc", "desc"]).default("asc"),
});

/** Most fields one ordered index may list. */
export const MAX_INDEX_FIELDS = 6;

/**
 * An ordered index over the documents of a collection: queries that filter by equality on its
 * leading fields and order by its remaining ones read their results in order, and stop at their
 * limit.
 */
export const CompositeIndexSpecSchema = z.object({
  name: z.string().min(1),
  /** A collection path, e.g. `tasks` or `channels/{channelId}/messages`; for a collection group, its name. */
  collection: z.string().min(1),
  /** Serve queries over every collection named `collection`, instead of those over one. */
  collectionGroup: z.boolean().default(false),
  fields: z.array(CompositeIndexFieldSchema).min(1).max(MAX_INDEX_FIELDS),
});
export type CompositeIndexSpec = z.infer<typeof CompositeIndexSpecSchema>;

const VectorMetricSchema = z.enum(["cosine", "dot", "l2"]);
export type VectorMetric = z.infer<typeof VectorMetricSchema>;

const VectorFieldSpecSchema = z.object({
  dimensions: z.number().int().min(1).max(4096),
  metric: VectorMetricSchema.default("cosine"),
});
export type VectorFieldSpec = z.infer<typeof VectorFieldSpecSchema>;

/**
 * Opt-in equality indexing of fields (dotted paths into nested maps, e.g. `address.city`) for
 * documents matching `match`. Nothing is indexed unless declared.
 */
export const IndexedFieldsSpecSchema = z.object({
  /** Document path template, e.g. `tasks/{taskId}` or `users/{userId}/{rest=**}`. */
  match: z.string().min(1),
  fields: z.array(z.string().min(1)).min(1),
});
export type IndexedFieldsSpec = z.infer<typeof IndexedFieldsSpecSchema>;

/** Opt-in full-text indexing of string fields (or arrays of strings) for documents matching `match`. */
export const FullTextFieldsSpecSchema = z.object({
  match: z.string().min(1),
  fields: z.array(z.string().min(1)).min(1),
});
export type FullTextFieldsSpec = z.infer<typeof FullTextFieldsSpecSchema>;

/** Opt-in vector indexing of numeric-array fields (field → dimensions/metric) for documents matching `match`. */
export const VectorFieldsSpecSchema = z.object({
  match: z.string().min(1),
  fields: z.record(z.string().min(1), VectorFieldSpecSchema),
});
export type VectorFieldsSpec = z.infer<typeof VectorFieldsSpecSchema>;

export const RulesSourceSchema = z
  .string()
  .refine((src) => new TextEncoder().encode(src).byteLength <= MAX_RULES_SOURCE_BYTES, {
    message: `Rules source exceeds ${MAX_RULES_SOURCE_BYTES} bytes`,
  });

/**
 * Everything a site enforces about its database (loaded from Git):
 * - `rules`: Security Rules source text (`match /users/{userId} { ... }`).
 * - `indexes`: ordered indexes, which let queries read only the page they return.
 * - `indexedFields`: opt-in equality indexes, which let queries skip scanning.
 * - `fullTextFields` / `vectorFields`: opt-in full-text and vector search indexes.
 * - `defaults`: whether documents that `rules` say nothing about follow the default rules (everyone
 *   who can open the site reads, editors write). Only rules from before there were such defaults have
 *   none: there, those documents stay closed until the rules change.
 * - `invokeDefault`: whether outside APIs and bindings that `rules` say nothing about follow them too
 *   (everyone who can open the site uses them). In rules from before that, only owners use those,
 *   until the rules change.
 */
export const SiteRulesBundleSchema = z.object({
  rules: RulesSourceSchema,
  indexes: z.array(CompositeIndexSpecSchema).default([]),
  indexedFields: z.array(IndexedFieldsSpecSchema).default([]),
  fullTextFields: z.array(FullTextFieldsSpecSchema).default([]),
  vectorFields: z.array(VectorFieldsSpecSchema).default([]),
  defaults: z.boolean().default(true),
  invokeDefault: z.boolean().default(true),
});
export type SiteRulesBundle = z.input<typeof SiteRulesBundleSchema>;

/** The active rules of a database as returned by `rules_inspect(get)`: canonical source plus its parsed AST. */
export interface ActiveRulesBundle {
  version: number;
  rules: string;
  ast: RulesetAst;
  indexes: CompositeIndexSpec[];
  indexedFields: IndexedFieldsSpec[];
  fullTextFields: FullTextFieldsSpec[];
  vectorFields: VectorFieldsSpec[];
  /** Whether documents that `rules` say nothing about follow the default rules, or are closed (rules from before those). */
  defaults: boolean;
  /** Whether outside APIs and bindings do too, or are for owners only (rules from before that default). */
  invokeDefault: boolean;
}

/** A rules compile error, positioned in the source when known. */
export interface RulesDiagnostic {
  message: string;
  line?: number;
  column?: number;
}

/** Actor agent metadata simulated in `rules_test` (`request.auth.token.flamingo.actor_agent`). */
const SimulatedActorAgentSchema = z.union([
  z.string().min(1),
  z.object({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
    handle: z.string().min(1).optional(),
    kind: z.enum(["coding", "runtime"]).default("coding"),
  }),
]);

/** Caller to simulate in `rules_test` (maps onto `request.auth`; always a signed-in org member). */
const SimulatedAuthSchema = z.object({
  principalType: z.enum(["user", "agent", "service"]).default("user"),
  uid: z.string().min(1),
  /** Effective org + site roles (`request.auth.token.flamingo.roles`). */
  roles: z.array(z.string().min(1)).default([]),
  /** Optional site-scoped roles merged into `request.auth.token.flamingo.roles`. */
  siteRoles: z.array(z.string().min(1)).optional(),
  teams: z.array(TeamSlugSchema).optional(),
  teamLeads: z.array(TeamSlugSchema).optional(),
  isGuest: z.boolean().optional(),
  /** Optional display name (`request.auth.token.flamingo.display_name`). */
  displayName: z.string().min(1).nullable().optional(),
  /** Optional coding/runtime agent acting for this caller (`request.auth.token.flamingo.actor_agent`). Pass a name string (e.g. `"Robin"`) or object. */
  actorAgent: SimulatedActorAgentSchema.nullable().optional(),
  /** Extra verified token claims (`request.auth.token.<claim>`). */
  claims: z.record(z.string(), z.unknown()).default({}),
  /** Active AgentSession bound to the request. */
  session: z
    .object({
      id: z.string().min(1),
      agentId: z.string().min(1),
      participants: z.array(z.string().min(1)).default([]),
      status: z.enum(["active", "paused", "closed"]).default("active"),
    })
    .nullable()
    .default(null),
});

export const RulesTestInputSchema = z.object({
  method: RuleMethodSchema,
  /** Document path, e.g. `users/usr_1/notes/n1`; for `list` also a collection's, e.g. `users/usr_1/notes`. */
  path: z.string().min(1),
  /** Draft rules source to test instead of the active rules. */
  rules: z.string().optional(),
  /** Simulated signed-in org member caller; omitted = the calling principal. */
  auth: SimulatedAuthSchema.optional(),
  /** Stored document (`resource`); omitted or `null` = the document does not exist. */
  resource: z
    .object({
      data: z.record(z.string(), z.unknown()),
      ownerId: z.string().nullable().optional(),
      sessionId: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  /** Document data after the write (`request.resource.data`) for create/update. */
  requestData: z.record(z.string(), z.unknown()).nullable().optional(),
});
export type RulesTestInput = z.input<typeof RulesTestInputSchema>;

export interface RulesTestResult {
  allowed: boolean;
  /** Set when the caller bypasses rules (database owner/admin or service principal). */
  bypass: "owner" | null;
  evaluations: AllowEvaluation[];
  /** Compile errors when a draft `rules` source fails to compile. */
  diagnostics: RulesDiagnostic[];
}

/** One sub-expression or function call checked while explaining a failing `allow` condition. */
export interface AllowConditionCheck {
  expr: string;
  result: boolean;
  error?: string;
  /** Name of the user-defined function invoked, if this check called one. */
  fn?: string;
  /** Breakdown of the sub-conditions or function body that produced this result. */
  details?: AllowConditionCheck[];
}

/** One evaluated `allow` statement in a rules decision trace. */
export interface AllowEvaluation {
  /** Full match path, e.g. `/users/{userId}/notes/{noteId}`. */
  match: string;
  methods: AllowMethod[];
  line?: number;
  column?: number;
  result: boolean;
  /** Set when this is one of the default rules, which decide where the site's own say nothing. */
  default?: true;
  /** Evaluation error that caused the condition to deny (e.g. missing field, null auth). */
  error?: string;
  /** Canonical printed condition expression (included in `rules_test` traces). */
  condition?: string;
  /** Sub-condition / function breakdown showing which check made this `allow` line false. */
  checks?: AllowConditionCheck[];
}

export interface SecurityCheckItem {
  id: string;
  title: string;
  state: "pass" | "warn" | "fail";
  target?: string;
  /** Line in the rules source the check refers to. */
  line?: number;
  warning?: string;
  solution?: string;
}

export interface SecurityAuditReport {
  version: string;
  state: "pass" | "warn" | "fail";
  checks: SecurityCheckItem[];
}
