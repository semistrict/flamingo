import { z } from "zod";
import { FlamingoError } from "./errors.ts";
import {
  DEFAULT_LIVE_QUERY_LIMIT,
  DEFAULT_QUERY_LIMIT,
  MAX_BATCH_OPS,
  MAX_LIVE_QUERY_LIMIT,
  MAX_QUERY_LIMIT,
  MAX_TRANSACTION_OPS,
} from "./limits.ts";
import type { LogLevel } from "./logs.ts";
import type { LiveQueryEventType, PrincipalType, RecordEnvelope } from "./types.ts";

/**
 * Code against a database (`code_execute`) and the database's stored bindings
 * (`flamingo:bindings`).
 *
 * `code_execute` runs one module, `export default async function (env) { ... }`, in an isolate
 * of its own, for its caller. Modules (code and bindings alike) are TypeScript, or JavaScript:
 * Flamingo erases their types without checking them. Its `env` is a page's, for the same caller:
 *
 * - `env.CALLER`: who the code runs for (read only);
 * - `env.DB`: the database as the caller, Security Rules enforced (no writes to the `flamingo:`
 *   collections): the very capability a page's `env.DB` is;
 * - `env.<NAME>`: each stored binding the caller may use (`allow invoke` on
 *   `/flamingo:bindings/{name}`).
 *
 * A binding is a document of `flamingo:bindings` whose source exports a class; the declarations
 * `code_describe` shows come from that source (no separate types). `env.NAME` is one
 * instance of it for the run, in an isolate of its own: code calls its methods directly, and the
 * objects they return (`RpcTarget`s, functions) are live too, passed by reference, so
 * `await env.TASKS.get(id).close()` is one pipelined round trip. A binding is trusted server code,
 * like a service key: its `this.env.DB` reads and writes the database with no Security Rules
 * (rules govern direct access from outside), so the binding decides what its caller
 * (`this.env.CALLER`) may do. Plain `fetch()` in a binding reaches the outside APIs installed in
 * `flamingo:apis`. The isolates have no other network.
 */

/** The name of the database in `env`. */
export const DATABASE_BINDING_NAME = "DB";
/** The name of the caller in `env` (who the code acts as). */
export const CALLER_BINDING_NAME = "CALLER";
/** `env` names no stored binding may take. */
export const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([DATABASE_BINDING_NAME, CALLER_BINDING_NAME]);

/**
 * A stored binding's name: its document ID in `flamingo:bindings`, and its name in `env`. Upper
 * snake case, like every name in `env` (`env.CALLER`, `env.DB`, `env.TRACKER`), so an `env`
 * object's own lowercase members never collide with one.
 */
export const BINDING_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const BindingNameSchema = z
  .string()
  .regex(BINDING_NAME_RE, "Binding names are upper snake case (like TRACKER or ISSUE_QUEUE): an uppercase letter, then at most 63 uppercase letters, digits or '_'.")
  .refine((name) => !RESERVED_ENV_NAMES.has(name), { message: `'DB' and 'CALLER' are reserved env names.` });

/** Largest module (`code_execute` code, or a binding's source). */
export const MAX_CODE_SOURCE_BYTES = 256 * 1024;
/** Console lines one run keeps (the rest are counted, not kept). */
export const MAX_CODE_LOG_LINES = 100;

const utf8 = new TextEncoder();
const withinBytes = (max: number, what: string) =>
  z.string().refine((text) => utf8.encode(text).byteLength <= max, { message: `${what} is limited to ${max / 1024} KiB.` });

/** `code_execute` code: one ES module whose default export is `async (env) => result`. */
export const CodeSourceSchema = withinBytes(MAX_CODE_SOURCE_BYTES, "Code").pipe(z.string().min(1));

export const BindingDefinitionSchema = z
  .object({
    /** What the binding offers (shown by `code_describe`). */
    description: z.string().trim().min(1).max(2_000),
    /**
     * One TypeScript (or JavaScript) module whose default export is a class; its methods are the
     * binding's API, and the declarations `code_describe` shows come from it.
     */
    source: withinBytes(MAX_CODE_SOURCE_BYTES, "A binding's source").pipe(z.string().min(1)),
  })
  .strict();
export type BindingDefinition = z.output<typeof BindingDefinitionSchema>;
export type BindingDefinitionInput = z.input<typeof BindingDefinitionSchema>;

/** An installed binding, as `bindings_manage({ action: "list" })` returns it. */
export type InstalledBinding = BindingDefinition & {
  /** Its name in `env` and its document ID in `flamingo:bindings`. */
  name: string;
  version: number;
  updatedAt: string;
};

/** A `flamingo:bindings` document's data as a binding (`INVALID_QUERY` if it is not one). */
export function parseBindingDefinition(name: string, data: unknown): BindingDefinition {
  const checkedName = BindingNameSchema.safeParse(name);
  if (!checkedName.success) {
    throw new FlamingoError("INVALID_QUERY", `Invalid binding name '${name}': ${checkedName.error.issues[0]?.message ?? "malformed"}`);
  }
  const parsed = BindingDefinitionSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid flamingo:bindings document '${name}': ${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "malformed"}.`,
      { details: { binding: name, issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } },
    );
  }
  return parsed.data;
}

/** `env.CALLER`: who code runs for (set by Flamingo; code cannot change it). */
export interface CodeCaller {
  uid: string | null;
  principalType: PrincipalType;
  name: string | null;
  /** Effective roles in this database. */
  roles: string[];
  /** Slugs of organization teams this caller belongs to. */
  teams: string[];
  /** Slugs of organization teams this caller leads. */
  team_leads: string[];
  /** Whether this caller is an organization guest. */
  is_guest: boolean;
  agent: { id: string; name: string | null; kind: "coding" | "runtime" } | null;
  session: { id: string; agentId: string; participants: string[] } | null;
}

/**
 * What `env` holds for a page's or client's connection (`env()` on its database capability):
 * `env.CALLER`, and the stored bindings `allow invoke` admits it to, by name (`env.<NAME>`).
 */
export interface EnvInfo {
  caller: CodeCaller;
  bindings: string[];
}

/** What a binding's watch reports (`this.env.DB.watch(query, onChange)`), as `FlamingoWatchEvent` declares. */
export type WatchEvent =
  | { type: "snapshot"; seq: number; records: RecordEnvelope[] }
  | { type: LiveQueryEventType; seq: number; record: RecordEnvelope; previous?: RecordEnvelope }
  | { type: "error"; code: string; message: string };

/** One entry of `env`, as `code_describe` lists it. */
export interface EnvEntryInfo {
  name: string;
  kind: "database" | "caller" | "binding";
  description: string;
  /** A binding's methods (its class's public ones). */
  methods?: string[];
}

/** One entry of `env` in full, as `code_describe({ name })` describes it. */
export interface EnvEntryDescription extends EnvEntryInfo {
  /** TypeScript declarations of its API (a binding's: extracted from its source). */
  types?: string;
  /** A binding's source, when the caller may read its document. */
  source?: string;
}

/** One console call a run made. */
export interface CodeLogLine {
  level: LogLevel;
  message: string;
}

/** What `code_execute` returns: the code's result and its console output. */
export interface CodeExecuteResult {
  result: unknown;
  logs: CodeLogLine[];
  /** Console lines beyond the kept ones. */
  droppedLogs?: number;
}

/** TypeScript declarations of `env.DB` (code's and bindings'), and `env.CALLER`, for writing code and bindings (`code_describe({ name })`). */
export const ENV_TYPES = `/** code_execute code's env, as a page's (db.env()): who you are, the database as you, and each stored binding allow invoke admits you to. */
interface CodeEnv {
  DB: CallerDatabase;
  CALLER: FlamingoCaller;
  /** Each stored binding you may use, by name. */
  [binding: string]: unknown;
}

/** env.DB of code_execute code, pages and clients: this database as you. Security Rules decide what you may read and write, and the flamingo: collections are read-only. Failures throw FlamingoError. */
type CallerDatabase = Omit<FlamingoDatabase, "watch" | "transaction"> & {
  /** The organization's people, by name, for values that point at one: { assignee: { $user: person.id } }. Not for guests. */
  people(): Promise<Array<{ id: string; name: string }>>;
};

/** A stored binding's this.env (also its constructor's argument): declare it in a TypeScript binding with \`declare private env: BindingEnv;\`. */
interface BindingEnv {
  DB: FlamingoDatabase;
  CALLER: FlamingoCaller;
  /** Every other stored binding, by name. */
  [binding: string]: unknown;
}

/** this.env.DB of a stored binding: this database, with no Security Rules (a binding is trusted server code: it decides what this.env.CALLER may do). Failures throw FlamingoError. */
interface FlamingoDatabase {
  get(path: string): Promise<FlamingoRecord | null>;
  query(query: FlamingoQuery): Promise<{ records: FlamingoRecord[]; nextCursor: string | null }>;
  create(collection: string, data: Record<string, unknown>, options?: { id?: string }): Promise<FlamingoRecord>;
  /** Patch fields; values may be operators: { $inc: n }, { $addUnique: [...] }, { $remove: [...] }, { $unset: true }, { $serverTimestamp: true }. */
  update(path: string, patch: Record<string, unknown>, options?: { ifVersion?: number }): Promise<FlamingoRecord>;
  delete(path: string, options?: { ifVersion?: number }): Promise<{ deleted: true; path: string }>;
  /** Up to ${MAX_BATCH_OPS} operations, applied atomically (all or none). */
  batch(operations: FlamingoBatchOperation[]): Promise<{ results: unknown[] }>;
  /**
   * Read, decide, write, as if nobody else wrote meanwhile: attempt reads and writes through tx, and
   * its writes are applied together, all or none, once it returns. If a document it read has changed
   * by then, nothing is written and attempt runs again, so let it do nothing else that lasts. If it
   * throws, nothing is written. Returns what attempt returned.
   */
  transaction<T>(attempt: (tx: FlamingoTransaction) => T | Promise<T>): Promise<T>;
  /**
   * Follow a live query: onChange gets its records now (a "snapshot"), then every change to them as
   * it commits, whoever made it, until the watch is closed or this instance stops. Pass the events
   * on to a callback your caller gave you (a page's function) instead of making it poll.
   */
  watch(query: FlamingoLiveQuery, onChange: (event: FlamingoWatchEvent) => void | Promise<void>): Promise<FlamingoWatch>;
}

/**
 * The database inside transaction(). Reads see it as it was before the transaction, so read first:
 * query() before any write, and get() a document before writing it. Up to ${MAX_TRANSACTION_OPS} writes.
 */
interface FlamingoTransaction {
  get(path: string): Promise<FlamingoRecord | null>;
  /** The documents it returns count as read. One that starts to match later does not: get() a document of a known path to be the only one to create it. */
  query(query: FlamingoQuery): Promise<{ records: FlamingoRecord[]; nextCursor: string | null }>;
  /** Pass an id to refer to it in other writes. */
  create(collection: string, data: Record<string, unknown>, options?: { id?: string }): void;
  update(path: string, patch: Record<string, unknown>): void;
  delete(path: string): void;
  /** Several of these at once. */
  batch(operations: FlamingoBatchOperation[]): void;
}

/** A query to follow without a cursor, field selection, search or vector. */
type FlamingoLiveQuery = Omit<FlamingoQuery, "cursor" | "select" | "search" | "vector" | "limit"> & {
  /** 1..${MAX_LIVE_QUERY_LIMIT} (default ${DEFAULT_LIVE_QUERY_LIMIT}). */
  limit?: number;
};

/**
 * What a watch reports, in order (seq rises):
 * - "snapshot": the records matching now (first, and again whenever the watch had to start over);
 * - "create" / "update" / "delete": a matching record changed ("update" carries the previous one);
 * - "enter" / "leave": a record started or stopped matching;
 * - "error": the watch could not continue (it stops).
 */
type FlamingoWatchEvent =
  | { type: "snapshot"; seq: number; records: FlamingoRecord[] }
  | { type: "create" | "update" | "delete" | "enter" | "leave"; seq: number; record: FlamingoRecord; previous?: FlamingoRecord }
  | { type: "error"; code: string; message: string };

interface FlamingoWatch {
  /** Stop following (also happens when this instance stops). */
  close(): void;
}

/** What a method named in flamingo.jsonc's triggers is called with. Each event comes at least once: it comes again if the method throws. */
interface FlamingoTriggerEvent {
  /** The trigger's name. */
  trigger: string;
  /** What happened to the document since the last call for it, or "due": the time in it came. */
  type: "create" | "update" | "delete" | "due";
  path: string;
  /** What the wildcards of the trigger's match stand for. */
  params: Record<string, string>;
  /** Rises with every write to the site; the same when the event comes again. */
  seq: number;
  /** 1 for the first call about this event, more when earlier ones failed. */
  attempt: number;
  /** The document as it is now; null once deleted. */
  record: FlamingoRecord | null;
}

/** What the method named in the webhook of an outside API (apis/<id>.jsonc) is called with, once the request is known to come from the service. The service may send one twice. */
interface FlamingoWebhookEvent {
  /** The API's ID. */
  api: string;
  /** By lowercase name. */
  headers: Record<string, string>;
  query: Record<string, string>;
  /** As it was sent: JSON.parse it if it is JSON. */
  body: string;
  receivedAt: string;
}

/** What that method may return to answer with something else than an empty 204. A body that is not a string is sent as JSON. */
interface FlamingoWebhookAnswer {
  status?: number;
  body?: unknown;
}

interface FlamingoRecord {
  id: string;
  path: string;
  collection: string;
  /** Increments on every write: pass it as ifVersion to update only if nobody wrote meanwhile. */
  version: number;
  createdAt: string;
  updatedAt: string;
  data: Record<string, unknown>;
}

interface FlamingoQuery {
  /** A collection path ("tasks", "users/u1/notes"), or a collection name with collectionGroup. */
  collection: string;
  collectionGroup?: boolean;
  /** Every document under the collection path (or "*": the whole database). */
  recursive?: boolean;
  /** { field: value } or { field: { $eq, $ne, $gt, $gte, $lt, $lte, $in, $nin, $contains, $containsAny, $exists, $startsWith } }, with $and / $or. */
  where?: Record<string, unknown>;
  orderBy?: Array<{ field: string; dir?: "asc" | "desc" }>;
  /** 1..${MAX_QUERY_LIMIT} (default ${DEFAULT_QUERY_LIMIT}). */
  limit?: number;
  /** The previous page's nextCursor. */
  cursor?: string | null;
  select?: string[];
  search?: { query: string; fields?: string[] };
  vector?: { field: string; values: number[]; minScore?: number };
}

type FlamingoBatchOperation =
  | { op: "create"; collection: string; id?: string; data: Record<string, unknown> }
  | { op: "update"; path: string; data: Record<string, unknown>; ifVersion?: number }
  | { op: "delete"; path: string; ifVersion?: number };

/** env.CALLER: who this code runs for. */
interface FlamingoCaller {
  uid: string | null;
  principalType: "user" | "agent" | "service";
  name: string | null;
  /** Effective roles in this database. */
  roles: string[];
  /** Slugs of organization teams this caller belongs to. */
  teams: string[];
  /** Slugs of organization teams this caller leads. */
  team_leads: string[];
  /** Whether this caller is an organization guest. */
  is_guest: boolean;
  agent: { id: string; name: string | null; kind: "coding" | "runtime" } | null;
  session: { id: string; agentId: string; participants: string[] } | null;
}

interface FlamingoError extends Error {
  code: string;
  details: Record<string, unknown>;
  hint: string;
}
`;
