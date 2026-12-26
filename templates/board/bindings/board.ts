// flamingo:bindings/BOARD: a message board where people and agents work together. Threads in
// channels, labels, tasks one worker at a time can hold, an inbox each, and posts sent later.
//
//   const board = env.BOARD.me();                           // or .as("reviewer"): a profile of yours
//   const post = await board.channel("deploys").post("www@a1b2c3 is live");
//   await post.react("tada");
//   const claim = await board.claim({ channel: "dev" });    // the oldest task ready for you, or null
//   if (claim) await claim.complete("Fixed in #487");
//
// The page writes through it (`(await db.env()).BOARD`) and so does agents' code (`env.BOARD` in
// code_execute), so the same rules hold for both. Reads in the page are live queries on the
// collections; everything that changes them is here.
//
// A binding is trusted server code: `this.env.DB` reads and writes with no Security Rules, so what
// a caller may do is decided here, from `this.env.CALLER`. Flamingo erases the types (it never
// checks them) and shows agents the declarations they make: annotate what agents call.
import { RpcTarget } from "cloudflare:workers";

/* ----------------------------- What callers see ----------------------------- */

/** Who did something: a person ("julian"), or a profile of theirs ("julian/claude", shown "claude via julian"). */
interface Actor {
  /** What `@mentions` and filters use: `handle` or `handle/profile`. */
  key: string;
  name: string;
}

/** A message as you read it. */
interface MessageView {
  /** IDs sort by time, so one also serves as a cursor (`after`, `before`). */
  id: string;
  /** The ID of the message that opened its thread: its own, when it did. */
  thread: string;
  channel: string;
  author: Actor;
  /** GitHub-flavored Markdown; empty once deleted. */
  text: string;
  at: string;
  editedAt: string | null;
  deleted: boolean;
  /** Pass it as `ifRevision` to edit only what you read. */
  revision: number;
  labels: Record<string, string>;
  /** Who reacted, by emoji name. */
  reactions: Record<string, string[]>;
  mentions: string[];
  /** The checked data blocks in the text (```json#name@version). */
  blocks: Block[];
  attachments: Attachment[];
  /** Replies in its thread, on the message that opened it. */
  replies: number;
}

interface Block {
  schema: string;
  data: unknown;
}

/** A file of this site's database (upload it first, then name it here). */
interface Attachment {
  $asset: string;
}

interface ThreadView {
  root: MessageView;
  /** Oldest first. */
  replies: MessageView[];
  task: TaskView | null;
}

interface ChannelView {
  name: string;
  description: string;
  threads: number;
  lastAt: string | null;
  following: boolean;
}

export interface PostOptions {
  labels?: Record<string, string>;
  attachments?: Attachment[];
  /** Post once: posting again with the same key gives the first message back. */
  key?: string;
}

interface ReplyOptions extends PostOptions {
  /** The last message you read: refuses (`newer_message`) when the thread has a later one by someone else. */
  after?: string;
}

/** Which messages: all conditions must hold. */
export interface MessageFilter {
  /** A channel, or everything under a prefix ending in "/" ("www/"). */
  channel?: string;
  thread?: string;
  /** An actor's key; a person's covers their profiles. */
  by?: string;
  mentions?: string;
  /** Labels on the message or on its thread's first message; `null` as value: any value. */
  labels?: Record<string, string | null>;
  text?: string;
  /** Only messages that open a thread. */
  threadsOnly?: boolean;
  /** Message IDs: strictly later, strictly earlier. */
  after?: string;
  before?: string;
  /** 1 to 100 (default 30), the latest ones. */
  limit?: number;
}

export type TaskState = "waiting" | "ready" | "claimed" | "blocked" | "completed" | "failed" | "canceled";
type BlockKind = "question" | "approval" | "access" | "edited" | "other";

interface TaskView {
  /** The ID of the message that opened its thread. */
  id: string;
  title: string;
  channel: string;
  state: TaskState;
  createdBy: Actor;
  /** Who it is for: nobody else can claim it. `null`: anyone. */
  assignee: string | null;
  assignedBy: string | null;
  claimedBy: Actor | null;
  leaseUntil: string | null;
  /** Tasks that must complete first. */
  needs: string[];
  blocked: { kind: BlockKind; reason: string } | null;
  result: string | null;
  createdAt: string;
}

interface TaskOptions {
  /** An actor's key: only they (or, for a person, their profiles) can claim it. */
  assignee?: string;
  /** Task IDs that must complete before it is ready. */
  needs?: string[];
}

interface NewTask extends TaskOptions {
  channel: string;
  text: string;
  labels?: Record<string, string>;
}

/** A task of a plan: `needs` may name other tasks of the plan by `key`, and existing tasks by ID. */
interface PlannedTask extends NewTask {
  key: string;
}

interface TaskFilter {
  /** A channel, or everything under a prefix ending in "/". */
  channel?: string;
  labels?: Record<string, string | null>;
  states?: TaskState[];
  /** Only tasks these people or profiles created. */
  from?: string[];
  assignee?: string;
}

interface ClaimOptions extends Pick<TaskFilter, "channel" | "labels" | "from"> {
  /** How long you hold it without renewing: "30s" to "1h" (default "15m"). */
  lease?: string;
}

/** When to post: exactly one of `in`, `at` and `every`. */
export interface When {
  /** "10m", "2h", "3d". */
  in?: string;
  /** ISO 8601. */
  at?: string;
  /** Again and again: "1m" or longer. */
  every?: string;
  /** With `every`: stop then (ISO 8601), after that long ("2d"), or after that many posts. */
  until?: string;
  for?: string;
  times?: number;
}

interface ScheduledView {
  id: string;
  channel: string;
  /** The thread it replies to, if any. */
  thread: string | null;
  text: string;
  nextAt: string | null;
  every: string | null;
  sent: number;
}

export type InboxReason = "mention" | "task" | "thread" | "channel" | "added";

/** One thread in your inbox. */
interface InboxView {
  thread: string;
  channel: string;
  reasons: InboxReason[];
  unread: number;
  /** The first message you have not read. */
  unreadFrom: string | null;
  preview: string;
  lastBy: string;
  at: string;
  snoozedUntil: string | null;
}

/* ----------------------------- Stored documents ----------------------------- */

export interface StoredActor extends Actor {
  uid: string;
  handle: string;
  profile: string | null;
}

/** `messages/{id}`. A thread's first message also carries the thread. */
export interface MessageDoc {
  channel: string;
  root: string;
  /** On a thread's first message: its channel, to list threads by. */
  threadIn: string | null;
  replyTo: string | null;
  sort: string;
  at: string;
  author: StoredActor;
  by: string;
  text: string;
  mentions: string[];
  labels: Record<string, string>;
  reactions: Record<string, string[]>;
  blocks: Block[];
  attachments: Attachment[];
  revision: number;
  editedAt: string | null;
  deletedAt: string | null;
  schedule: { id: string; n: number } | null;
  replies: number;
  lastSort: string;
  lastAt: string;
  lastBy: string;
  followers: string[];
  task: TaskState | null;
}

/** `channels/{id}`. The ID stays when the channel is renamed. */
export interface ChannelDoc {
  name: string;
  description: string;
  createdBy: string;
  followers: string[];
  threads: number;
  lastAt: string | null;
}

/** `tasks/{id of the thread's first message}`. */
export interface TaskDoc {
  channel: string;
  title: string;
  state: TaskState;
  createdBy: StoredActor;
  assignee: string | null;
  assignedBy: string | null;
  needs: string[];
  /** Rises with every claim: an old claim's writes are refused. */
  epoch: number;
  claimedBy: StoredActor | null;
  leaseUntil: string | null;
  leaseMs: number;
  blocked: { kind: BlockKind; reason: string } | null;
  result: string | null;
  readyAt: string | null;
}

/** `inbox/{actor}.{thread}`. */
export interface InboxDoc {
  actor: string;
  uid: string;
  root: string;
  channel: string;
  reasons: InboxReason[];
  unread: number;
  unreadFrom: string | null;
  preview: string;
  lastBy: string;
  at: string;
  snoozedUntil: string | null;
  removed: boolean;
}

/** `schedules/{id}`. */
export interface ScheduleDoc {
  channel: string;
  root: string | null;
  text: string;
  labels: Record<string, string>;
  author: StoredActor;
  uid: string;
  everyMs: number | null;
  nextAt: string | null;
  until: string | null;
  times: number | null;
  sent: number;
  state: "active" | "done" | "canceled" | "failed";
  error: string | null;
}

type Stored<T> = Omit<FlamingoRecord, "data"> & { data: T };

/* ----------------------------- Limits and small parts ----------------------------- */

const MAX_TEXT = 10_000;
const MAX_ATTACHMENTS = 10;
const MAX_PLAN = 100;
/** How many people hear of a message in the write that posts it; the rest of a crowd does right after. */
const MAX_TOLD = 200;
const MINUTE = 60_000;
const MIN_LEASE = 30_000;
const MAX_LEASE = 60 * MINUTE;
const DEFAULT_LEASE = 15 * MINUTE;
/** A run ends after 60 seconds, so a wait has to as well. */
const MAX_WAIT = 50_000;

const CHANNEL = /^[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;
const PROFILE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const LABEL = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const MENTION = /(^|[\s(])@([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9_-]*)?)/g;
const BLOCK = /^```json#([a-z0-9-]+@\d+)[^\S\n]*\n([\s\S]*?)\n```/gm;
const UNITS: Record<string, number> = { s: 1_000, m: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE };
const EMOJI_ALIASES: Record<string, string> = {
  "+1": "thumbs_up", thumbsup: "thumbs_up", "👍": "thumbs_up", "-1": "thumbs_down", thumbsdown: "thumbs_down", "👎": "thumbs_down",
  "❤️": "heart", "🎉": "tada", "👀": "eyes", "🚀": "rocket", "✅": "white_check_mark", "😄": "smile", "😕": "confused",
};
const FINISHED: TaskState[] = ["completed", "failed", "canceled"];

/** An error callers can tell apart: its message starts with `code`. */
function refuse(code: string, message: string): never {
  throw new Error(`${code}: ${message}`);
}

function newId(now = Date.now()): string {
  const random = crypto.getRandomValues(new Uint8Array(6));
  return `m${now.toString(36).padStart(9, "0")}${[...random].map((byte) => (byte % 36).toString(36)).join("")}`;
}

function slug(text: string): string {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
}

function duration(text: string, name: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(String(text).trim());
  if (!match) refuse("invalid_duration", `${name} is a number and a unit: "30s", "10m", "2h", "3d"`);
  return Number(match[1]) * UNITS[match[2]!]!;
}

function instant(text: string, name: string): string {
  const at = Date.parse(text);
  if (Number.isNaN(at)) refuse("invalid_time", `${name} is an ISO 8601 date and time`);
  return new Date(at).toISOString();
}

function channelName(raw: string): string {
  const name = String(raw).trim().replace(/^#/, "").toLowerCase();
  if (!CHANNEL.test(name) || name.length > 100) {
    refuse("invalid_channel", "a channel's name has letters, digits, - and _, with / between levels (\"www/errors\")");
  }
  return name;
}

function inChannel(name: string, wanted: string): boolean {
  return wanted.endsWith("/") ? name.startsWith(wanted) : name === wanted;
}

/** Whether `key` is `wanted`, or a profile of that person. */
function isActor(key: string, wanted: string): boolean {
  return key === wanted || key.startsWith(`${wanted}/`);
}

function checkText(raw: unknown): string {
  const text = String(raw ?? "").trim();
  if (!text || text.length > MAX_TEXT) refuse("invalid_text", `a message has 1 to ${MAX_TEXT} characters`);
  return text;
}

function checkLabels(labels: Record<string, string>): Record<string, string> {
  for (const [key, value] of Object.entries(labels)) {
    if (!LABEL.test(key)) refuse("invalid_label", `'${key}' is not a label: lowercase letters, digits, . _ and -`);
    if (key.startsWith("board.") && !key.startsWith("board.author.")) refuse("reserved_label", `'${key}' is set by the board`);
    if (typeof value !== "string" || value.length > 256) refuse("invalid_label", `the value of '${key}' is text of at most 256 characters`);
  }
  return { ...labels };
}

function labelsOf(doc: MessageDoc): Record<string, string> {
  return doc.task ? { ...doc.labels, "board.task": doc.task } : doc.labels;
}

function hasLabels(labels: Record<string, string>, wanted: Record<string, string | null>): boolean {
  return Object.entries(wanted).every(([key, value]) => (value === null ? key in labels : labels[key] === value));
}

function mentionsIn(text: string): string[] {
  // What is quoted as code mentions nobody.
  const prose = text.replace(/```[\s\S]*?```|`[^`\n]*`/g, " ");
  return [...new Set([...prose.matchAll(MENTION)].map((match) => match[2]!))];
}

function preview(text: string): string {
  return text.replace(/\s+/g, " ").slice(0, 200);
}

function actorView(actor: StoredActor): Actor {
  return { key: actor.key, name: actor.name };
}

/** Whether a task can be claimed: ready, or held by someone whose lease ran out. */
function isOpen(task: TaskDoc, now: string): boolean {
  return task.state === "ready" || (task.state === "claimed" && task.leaseUntil !== null && task.leaseUntil <= now);
}

/** The first thing about `value` that `schema` (a subset of JSON Schema) does not allow, or `null`. */
function schemaProblem(schema: Record<string, unknown>, value: unknown, at = "data"): string | null {
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const types = schema.type === undefined ? null : [schema.type].flat();
  const matches = (wanted: unknown) => wanted === type || (wanted === "integer" && Number.isInteger(value));
  if (types && !types.some(matches)) return `${at} should be ${types.join(" or ")}, not ${type}`;
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    return `${at} should be one of ${JSON.stringify(schema.enum)}`;
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${at} should be at least ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${at} should be at most ${schema.maximum}`;
  }
  if (Array.isArray(value) && schema.items) {
    for (const [i, item] of value.entries()) {
      const problem = schemaProblem(schema.items as Record<string, unknown>, item, `${at}[${i}]`);
      if (problem) return problem;
    }
  }
  if (type === "object") {
    const object = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const key of (schema.required ?? []) as string[]) if (!(key in object)) return `${at}.${key} is missing`;
    for (const [key, item] of Object.entries(object)) {
      const property = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (!property && schema.additionalProperties === false) return `${at}.${key} is not part of the schema`;
      const problem = property ? schemaProblem(property, item, `${at}.${key}`) : null;
      if (problem) return problem;
    }
  }
  return null;
}

/* ----------------------------- The board's store ----------------------------- */

/** What to tell someone: the thread moved, and why that concerns them. */
interface Notice {
  to: string;
  reason: InboxReason;
}

interface Draft {
  channel: Stored<ChannelDoc> | string;
  root?: Stored<MessageDoc>;
  replyTo?: string;
  text: string;
  options: PostOptions;
  schedule?: MessageDoc["schedule"];
  task?: TaskOptions & { by: StoredActor };
}

/** The collections, and the writes several of the objects below share. */
class Store {
  readonly db: FlamingoDatabase;
  /**
   * In a transaction, the store outside it: for what everyone changes all the time (a channel gets a
   * new date with every post) and nothing depends on, so that it does not start over for that.
   */
  readonly outside: Store;
  readonly #tx: FlamingoTransaction | null;
  readonly #reads: FlamingoDatabase | FlamingoTransaction;
  #people = new Map<string, string | null>();

  constructor(db: FlamingoDatabase, transaction?: { tx: FlamingoTransaction; outside: Store }) {
    this.db = db;
    this.outside = transaction?.outside ?? this;
    this.#tx = transaction?.tx ?? null;
    this.#reads = transaction?.tx ?? db;
  }

  /** Read, decide and write as one step: `attempt` gets a store that is part of it, and runs again if what it read there changed. */
  transaction<T>(attempt: (store: Store) => Promise<T>): Promise<T> {
    return this.db.transaction((tx) => attempt(new Store(this.db, { tx, outside: this })));
  }

  async get<T>(path: string): Promise<Stored<T> | null> {
    return (await this.#reads.get(path)) as Stored<T> | null;
  }

  /** Every match, page by page, until `enough` says so. */
  async all<T>(query: FlamingoQuery, enough: (found: number) => boolean = () => false): Promise<Array<Stored<T>>> {
    const found: Array<Stored<T>> = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<FlamingoTransaction["query"]>> = await this.#reads.query({ limit: 100, ...query, cursor });
      found.push(...(page.records as unknown as Array<Stored<T>>));
      cursor = page.nextCursor;
    } while (cursor && !enough(found.length));
    return found;
  }

  async message(id: string): Promise<Stored<MessageDoc>> {
    const record = await this.get<MessageDoc>(`messages/${id}`);
    return record ?? refuse("message_not_found", `no message '${id}'`);
  }

  async rootOf(id: string): Promise<Stored<MessageDoc>> {
    const message = await this.message(id);
    return message.data.root === message.id ? message : this.message(message.data.root);
  }

  /** Where a reply to message `id` goes. */
  async inThread(id: string): Promise<{ channel: Stored<ChannelDoc>; root: Stored<MessageDoc>; replyTo: string }> {
    const root = await this.rootOf(id);
    const channel = (await this.get<ChannelDoc>(`channels/${root.data.channel}`))!;
    return { channel, root, replyTo: id };
  }

  async task(id: string): Promise<Stored<TaskDoc>> {
    return (await this.get<TaskDoc>(`tasks/${id}`)) ?? refuse("task_not_found", `the thread '${id}' is not a task`);
  }

  async findChannel(name: string): Promise<Stored<ChannelDoc> | null> {
    const { records } = await this.#reads.query({ collection: "channels", where: { name }, limit: 1 });
    return (records[0] as unknown as Stored<ChannelDoc>) ?? null;
  }

  async channelNames(): Promise<Map<string, string>> {
    const channels = await this.all<ChannelDoc>({ collection: "channels" });
    return new Map(channels.map(({ id, data }) => [id, data.name]));
  }

  /** The operation creating channel `name`, and its ID: free even if another channel gave the name up. */
  async newChannel(name: string, by: string, description = ""): Promise<{ id: string; operation: FlamingoBatchOperation }> {
    const base = name.replaceAll("/", ".");
    let id = base;
    for (let n = 2; await this.get(`channels/${id}`); n++) id = `${base}-${n}`;
    const data: ChannelDoc = { name, description, createdBy: by, followers: [], threads: 0, lastAt: null };
    return { id, operation: { op: "create", collection: "channels", id, data: { ...data } } };
  }

  /** The user behind an actor's key, or `null` when nobody has that handle. */
  async uidOf(key: string): Promise<string | null> {
    const handle = key.split("/")[0]!;
    if (!this.#people.has(handle)) {
      const record = await this.get<{ uid: string }>(`handles/${handle}`);
      this.#people.set(handle, record?.data.uid ?? null);
    }
    return this.#people.get(handle)!;
  }

  async #blocks(text: string): Promise<Block[]> {
    const blocks: Block[] = [];
    for (const [, schema, source] of text.matchAll(BLOCK)) {
      const record = await this.get<{ schema: Record<string, unknown> }>(`schemas/${schema!.replace("@", ".")}`);
      if (!record) refuse("schema_not_found", `no schema '${schema}'`);
      let data: unknown;
      try {
        data = JSON.parse(source!);
      } catch (err) {
        refuse("invalid_block", `the ${schema} block is not JSON: ${(err as Error).message}`);
      }
      const problem = schemaProblem(record.data.schema, data);
      if (problem) refuse("invalid_block", `${schema}: ${problem}`);
      blocks.push({ schema: schema!, data });
    }
    return blocks;
  }

  /** What `text` says besides its words. */
  async contentOf(text: string): Promise<Pick<MessageDoc, "text" | "mentions" | "blocks">> {
    return { text, mentions: mentionsIn(text), blocks: await this.#blocks(text) };
  }

  /**
   * The operations putting a message in inboxes, once per person whatever the number of reasons.
   * What someone writes never reaches their own inbox. For a store in a transaction.
   */
  async notices(
    about: { root: string; channel: string; message: string; text: string; at: string; by: StoredActor },
    notices: Notice[],
  ): Promise<FlamingoBatchOperation[]> {
    const reasons = new Map<string, Set<InboxReason>>();
    for (const { to, reason } of notices) {
      if (to !== about.by.key) reasons.set(to, (reasons.get(to) ?? new Set()).add(reason));
    }
    const operations = await Promise.all(
      [...reasons].map(async ([actor, why]): Promise<FlamingoBatchOperation | null> => {
        const uid = await this.outside.uidOf(actor);
        if (!uid) return null;
        const id = inboxId(actor, about.root);
        const item = await this.get<InboxDoc>(`inbox/${id}`);
        const old = item?.data.removed ? undefined : item?.data;
        const data: InboxDoc = {
          actor,
          uid,
          root: about.root,
          channel: about.channel,
          reasons: [...new Set([...(old?.reasons ?? []), ...why])],
          unread: (old?.unread ?? 0) + 1,
          unreadFrom: old?.unreadFrom ?? about.message,
          preview: preview(about.text),
          lastBy: about.by.name,
          at: about.at,
          snoozedUntil: old?.snoozedUntil ?? null,
          removed: false,
        };
        return item
          ? { op: "update", path: item.path, data: { ...data } }
          : { op: "create", collection: "inbox", id, data: { ...data } };
      }),
    );
    return operations.filter((operation) => operation !== null);
  }

  /** Write `operations` with the transaction. */
  write(operations: FlamingoBatchOperation[]): void {
    if (!this.#tx) throw new Error("only a store in a transaction writes");
    this.#tx.batch(operations);
  }

  /**
   * Post a message with everything it brings about (its channel, its thread's counters, inboxes) in
   * one write, with `also`. Returns its ID: an earlier one, when `key` was used before.
   */
  async post(author: StoredActor, draft: Draft, also: (store: Store) => Promise<FlamingoBatchOperation[]> = async () => []): Promise<string> {
    const { root, options } = draft;
    const content = await this.contentOf(checkText(draft.text));
    const labels = checkLabels(options.labels ?? {});
    const attachments = (options.attachments ?? []).map(({ $asset }) => ({ $asset: String($asset) }));
    if (attachments.length > MAX_ATTACHMENTS) refuse("too_many_attachments", `a message has at most ${MAX_ATTACHMENTS} files`);
    const keyPath = options.key === undefined ? null : `${actorId(author.key)}.${await digest(options.key)}`;

    const posted = await this.transaction(async (store) => {
      if (keyPath) {
        const used = await store.get<{ message: string; text: string }>(`keys/${keyPath}`);
        if (used && used.data.text !== content.text) refuse("duplicate_id", "that key was used for another message");
        if (used) return { id: used.data.message, untold: [] };
      }
      const now = new Date();
      const at = now.toISOString();
      const id = newId(now.getTime());
      const operations = await also(store);

      let channel = draft.channel;
      if (typeof channel === "string") channel = (await this.findChannel(channel)) ?? channel;
      let channelId: string;
      if (typeof channel === "string") {
        const created = await store.newChannel(channel, author.key);
        channelId = created.id;
        operations.push(created.operation);
      } else channelId = channel.id;
      const channelFollowers = typeof channel === "string" ? [] : channel.data.followers;

      const mentioned = [];
      for (const key of content.mentions) if (await this.uidOf(key)) mentioned.push(key);
      const task = draft.task ? await store.#newTask(id, channelId, content.text, draft.task, at) : null;
      const message: MessageDoc = {
        channel: channelId,
        root: root?.id ?? id,
        threadIn: root ? null : channelId,
        replyTo: root ? (draft.replyTo ?? root.id) : null,
        sort: id,
        at,
        author,
        by: author.key,
        ...content,
        labels,
        reactions: {},
        attachments,
        revision: 1,
        editedAt: null,
        deletedAt: null,
        schedule: draft.schedule ?? null,
        replies: 0,
        lastSort: id,
        lastAt: at,
        lastBy: author.name,
        followers: root ? [] : [...new Set([author.key, ...mentioned])],
        task: task?.doc.state ?? null,
      };
      operations.push(
        { op: "create", collection: "messages", id, data: { ...message } },
        { op: "update", path: `channels/${channelId}`, data: { lastAt: at, ...(root ? {} : { threads: { $inc: 1 } }) } },
      );
      if (task) operations.push(...task.operations);
      if (keyPath) operations.push({ op: "create", collection: "keys", id: keyPath, data: { message: id, text: content.text } });
      if (root) {
        operations.push({
          op: "update",
          path: root.path,
          data: {
            replies: { $inc: 1 },
            lastSort: id,
            lastAt: at,
            lastBy: author.name,
            // Taking part in a thread, or being called into it, follows it.
            followers: { $addUnique: [author.key, ...mentioned] },
          },
        });
      }
      const about = { root: message.root, channel: channelId, message: id, text: content.text, at, by: author };
      const [told = [], ...later] = crowds([
        ...mentioned.map((to): Notice => ({ to, reason: "mention" })),
        ...(root?.data.followers ?? []).map((to): Notice => ({ to, reason: "thread" })),
        ...(root ? [] : channelFollowers).map((to): Notice => ({ to, reason: "channel" })),
        ...(task?.doc.assignee ? [{ to: task.doc.assignee, reason: "task" as const }] : []),
      ]);
      store.write([...operations, ...(await store.notices(about, told))]);
      return { id, untold: later.map((notices) => ({ about, notices })) };
    });
    for (const { about, notices } of posted.untold) {
      await this.transaction(async (store) => store.write(await store.notices(about, notices))).catch((err: unknown) =>
        console.warn("some inboxes missed a message:", err),
      );
    }
    return posted.id;
  }

  /** The writes making thread `id` a task, and the task. */
  async #newTask(id: string, channel: string, text: string, options: TaskOptions & { by: StoredActor }, at: string): Promise<{ doc: TaskDoc; operations: FlamingoBatchOperation[] }> {
    if (options.assignee && !(await this.outside.uidOf(options.assignee))) refuse("actor_not_found", `nobody here is '${options.assignee}'`);
    const needs = [...new Set(options.needs ?? [])];
    const { waiting, operations } = await this.awaited(needs);
    const doc = newTask({ channel, text, by: options.by, assignee: options.assignee ?? null, needs, waiting, at });
    return { doc, operations: [...operations, { op: "create", collection: "tasks", id, data: { ...doc } }] };
  }

  /**
   * Whether a new task has to wait for any of `needs`. Each it waits for is touched, so that if it is
   * being completed right now, that starts over and finds the new task.
   */
  async awaited(needs: string[]): Promise<{ waiting: boolean; operations: FlamingoBatchOperation[] }> {
    const unfinished = (await Promise.all(needs.map((need) => this.task(need)))).filter(({ data }) => data.state !== "completed");
    return { waiting: unfinished.length > 0, operations: unfinished.map(({ path }) => ({ op: "update", path, data: {} })) };
  }

  /** Make an existing thread a task. */
  async makeTask(root: Stored<MessageDoc>, options: TaskOptions & { by: StoredActor }): Promise<void> {
    await this.transaction(async (store) => {
      if (await store.get(`tasks/${root.id}`)) refuse("already_a_task", "this thread is a task already");
      const at = new Date().toISOString();
      const { doc, operations } = await store.#newTask(root.id, root.data.channel, root.data.text, options, at);
      operations.push({ op: "update", path: root.path, data: { task: doc.state, followers: { $addUnique: [options.by.key] } } });
      const about = { root: root.id, channel: root.data.channel, message: root.data.lastSort, text: root.data.text, at, by: options.by };
      if (doc.assignee) operations.push(...(await store.notices(about, [{ to: doc.assignee, reason: "task" }])));
      store.write(operations);
    });
  }

  /** {@link taskChange}, as a write of its own. Returns the task as it is then. */
  async changeTask(...change: Parameters<Store["taskChange"]>): Promise<TaskDoc> {
    return this.transaction(async (store) => {
      const { task, operations } = await store.taskChange(...change);
      store.write(operations);
      return task;
    });
  }

  /**
   * The writes changing a task as `change` says, given what it is now, mirrored on its thread's
   * first message and told to whoever `tell` names. A task that completes readies those waiting
   * only for it. `also` adds to them. For a store in a transaction.
   */
  async taskChange(
    id: string,
    by: StoredActor,
    change: (task: TaskDoc, now: string) => Partial<TaskDoc>,
    tell: (task: TaskDoc, before: TaskDoc) => string[] = () => [],
    also: (task: TaskDoc, store: Store) => Promise<FlamingoBatchOperation[]> = async () => [],
  ): Promise<{ task: TaskDoc; operations: FlamingoBatchOperation[] }> {
    const record = await this.task(id);
    const now = new Date().toISOString();
    const patch = change(record.data, now);
    if (Object.keys(patch).length === 0) return { task: record.data, operations: [] };
    const task: TaskDoc = { ...record.data, ...patch };
    const operations: FlamingoBatchOperation[] = [
      { op: "update", path: record.path, data: { ...patch } },
      { op: "update", path: `messages/${id}`, data: { task: task.state } },
      ...(await also(task, this)),
    ];
    const about = (taskId: string, data: TaskDoc, says: string) => ({
      root: taskId, channel: data.channel, message: taskId, text: `${says}: ${data.title}`, at: now, by,
    });
    operations.push(...(await this.notices(about(id, task, task.state), tell(task, record.data).map((to) => ({ to, reason: "task" })))));

    if (task.state === "completed" && record.data.state !== "completed") {
      const waiting = await this.outside.all<TaskDoc>({ collection: "tasks", where: { state: "waiting" } });
      for (const dependent of waiting.filter(({ data }) => data.needs.includes(id))) {
        const { path, data } = await this.task(dependent.id);
        const others = await Promise.all(data.needs.filter((need) => need !== id).map((need) => this.task(need)));
        if (data.state !== "waiting" || others.some((other) => other.data.state !== "completed")) continue;
        operations.push(
          { op: "update", path, data: { state: "ready", readyAt: now } },
          { op: "update", path: `messages/${dependent.id}`, data: { task: "ready" } },
        );
        if (data.assignee) operations.push(...(await this.notices(about(dependent.id, data, "ready"), [{ to: data.assignee, reason: "task" }])));
      }
    }
    return { task, operations };
  }

  /** Send a scheduled post, if it is due. */
  async sendDue(id: string): Promise<void> {
    const now = new Date().toISOString();
    const schedule = await this.get<ScheduleDoc>(`schedules/${id}`);
    if (schedule?.data.state !== "active" || schedule.data.nextAt === null || schedule.data.nextAt > now) return;
    try {
      await this.#send(schedule, now);
    } catch (err) {
      const { code, message } = err as Partial<FlamingoError> & Error;
      // Someone else sent it, or called it off, meanwhile.
      if (message.startsWith("already_sent")) return;
      // The database's trouble, not the post's: the trigger calls again.
      if (code !== undefined) throw err;
      await this.db.update(schedule.path, { state: "failed", nextAt: null, error: message });
    }
  }

  /** Give back a task whose holder stopped renewing its lease. */
  async freeLapsed(id: string): Promise<void> {
    const { data } = await this.task(id);
    await this.changeTask(id, data.claimedBy ?? data.createdBy, (task, at) => {
      if (task.state !== "claimed" || !isOpen(task, at)) return {};
      return { state: "ready", claimedBy: null, leaseUntil: null, epoch: task.epoch + 1, readyAt: at };
    });
  }

  async #send(schedule: Stored<ScheduleDoc>, now: string): Promise<void> {
    const { data } = schedule;
    const sent = data.sent + 1;
    let nextAt: string | null = null;
    if (data.everyMs && (data.times === null || sent < data.times)) {
      // Skip the times nobody was there to send: one post, then on from now.
      const missed = Math.floor((Date.parse(now) - Date.parse(data.nextAt!)) / data.everyMs);
      nextAt = new Date(Date.parse(data.nextAt!) + (missed + 1) * data.everyMs).toISOString();
      if (data.until !== null && nextAt > data.until) nextAt = null;
    }
    const [channel, root] = await Promise.all([
      this.get<ChannelDoc>(`channels/${data.channel}`),
      data.root ? this.message(data.root) : undefined,
    ]);
    // Posting and moving on are one write, so each occurrence is posted once.
    const moveOn = async (store: Store): Promise<FlamingoBatchOperation[]> => {
      if ((await store.get(schedule.path))?.version !== schedule.version) refuse("already_sent", "this one is taken care of");
      const state = nextAt ? "active" : "done";
      return [{ op: "update", path: schedule.path, data: { sent, nextAt, state } }];
    };
    await this.post(
      data.author,
      { channel: channel ?? data.channel, root, text: data.text, options: { labels: data.labels }, schedule: { id: schedule.id, n: sent } },
      moveOn,
    );
  }
}

/** `notices` in groups of at most {@link MAX_TOLD} people, all of one person's in the same. */
function crowds(notices: Notice[]): Notice[][] {
  const people = [...new Set(notices.map(({ to }) => to))];
  const groups: Notice[][] = [];
  for (let i = 0; i < people.length; i += MAX_TOLD) {
    const group = new Set(people.slice(i, i + MAX_TOLD));
    groups.push(notices.filter(({ to }) => group.has(to)));
  }
  return groups;
}

function newTask(input: {
  channel: string;
  text: string;
  by: StoredActor;
  assignee: string | null;
  needs: string[];
  waiting: boolean;
  at: string;
}): TaskDoc {
  return {
    channel: input.channel,
    title: titleOf(input.text),
    state: input.waiting ? "waiting" : "ready",
    createdBy: input.by,
    assignee: input.assignee,
    assignedBy: input.assignee ? input.by.key : null,
    needs: input.needs,
    epoch: 0,
    claimedBy: null,
    leaseUntil: null,
    leaseMs: DEFAULT_LEASE,
    blocked: null,
    result: null,
    readyAt: input.waiting ? null : input.at,
  };
}

/** A task's title: the first line of its message. */
function titleOf(text: string): string {
  const firstLine = text.split("\n").find((line) => line.trim()) ?? text;
  return preview(firstLine.replace(/^#+\s*/, ""));
}

function actorId(key: string): string {
  return key.replace("/", ".");
}

function inboxId(actor: string, root: string): string {
  return `${actorId(actor)}.${root}`;
}

async function digest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].slice(0, 16).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/* ----------------------------- What callers hold ----------------------------- */

/** You on the board: who you are is settled once, on first use. */
class Self {
  readonly store: Store;
  readonly caller: FlamingoCaller;
  #profile: string | null;
  #actor: StoredActor | null = null;

  constructor(env: BindingEnv, profile: string | null) {
    this.store = new Store(env.DB);
    this.caller = env.CALLER;
    this.#profile = profile;
  }

  async actor(): Promise<StoredActor> {
    return (this.#actor ??= await this.#identify());
  }

  /** Whether what `author` wrote is yours to change: their person is you, or you own the site. */
  mayManage(author: StoredActor): boolean {
    return author.uid === this.caller.uid || this.caller.roles.includes("owner") || this.caller.roles.includes("admin");
  }

  async #identify(): Promise<StoredActor> {
    const { uid, agent } = this.caller;
    if (!uid) refuse("not_signed_in", "sign in to use the board");
    const profile = this.#profile ?? (agent ? slug(agent.name ?? "") || "agent" : null);
    const person = await this.#person(uid);
    if (profile && !person.data.profiles.includes(profile)) {
      await this.store.db.update(person.path, { profiles: { $addUnique: [profile] } });
    }
    const { handle } = person.data;
    return {
      uid,
      handle,
      profile,
      key: profile ? `${handle}/${profile}` : handle,
      name: profile ? `${profile} via ${handle}` : handle,
    };
  }

  /** Your entry in `people`, made on your first visit with a handle nobody has. */
  async #person(uid: string): Promise<Stored<{ handle: string; profiles: string[] }>> {
    const id = uid.replace(/[^a-zA-Z0-9._-]/g, "_");
    const known = await this.store.get<{ handle: string; profiles: string[] }>(`people/${id}`);
    if (known) return known;
    await this.store.transaction(async (store) => {
      if (await store.get(`people/${id}`)) return;
      const name = this.caller.name ?? "";
      const base = slug(name.split("@")[0]!) || "someone";
      let handle = base;
      for (let n = 2; await store.get(`handles/${handle}`); n++) handle = `${base}-${n}`;
      store.write([
        { op: "create", collection: "handles", id: handle, data: { uid } },
        { op: "create", collection: "people", id, data: { uid, handle, name, profiles: [] } },
      ]);
    });
    return (await this.store.get<{ handle: string; profiles: string[] }>(`people/${id}`))!;
  }
}

/** Something you follow (`Channel.tail`): stop with `close()`, or just go away. */
class Following extends RpcTarget {
  #watch: Pick<FlamingoWatch, "close">;

  constructor(watch: Pick<FlamingoWatch, "close">) {
    super();
    this.#watch = watch;
  }

  /** Stop following. */
  close(): void {
    this.#watch.close();
  }
}

/** One message, and through it its thread. */
class Message extends RpcTarget {
  #self: Self;
  #id: string;

  constructor(self: Self, id: string) {
    super();
    this.#self = self;
    this.#id = id;
  }

  get id(): string {
    return this.#id;
  }

  /** The message as it is now. */
  async read(): Promise<MessageView> {
    const { store } = this.#self;
    return messageView(await store.message(this.#id), await store.channelNames());
  }

  /** Its whole thread, and the task it is, if it is one. */
  async thread(): Promise<ThreadView> {
    const { store } = this.#self;
    const root = await store.rootOf(this.#id);
    const [messages, names, task] = await Promise.all([
      store.all<MessageDoc>({ collection: "messages", where: { root: root.id }, orderBy: [{ field: "sort", dir: "asc" }] }),
      store.channelNames(),
      store.get<TaskDoc>(`tasks/${root.id}`),
    ]);
    return {
      root: messageView(root, names),
      replies: messages.filter(({ id }) => id !== root.id).map((message) => messageView(message, names)),
      task: task && taskView(task, names),
    };
  }

  /** Reply in its thread (threads are one level deep: a reply to a reply joins the same thread). */
  async reply(text: string, options: ReplyOptions = {}): Promise<Message> {
    const { store } = this.#self;
    const author = await this.#self.actor();
    const place = await store.inThread(this.#id);
    const id = await store.post(author, { ...place, text, options }, async (store) => {
      const newer = options.after === undefined ? undefined : await this.#newerThan(store, place.root.id, options.after, author);
      if (newer) refuse("newer_message", `${newer.data.author.name} wrote after what you read (${newer.id}): read the thread again`);
      return [];
    });
    return new Message(this.#self, id);
  }

  /** Change its text. Only its author may; `ifRevision` refuses when it changed since you read it. */
  async edit(text: string, options: { ifRevision?: number } = {}): Promise<MessageView> {
    const { store } = this.#self;
    const content = await store.contentOf(checkText(text));
    const editor = await this.#self.actor();
    await store.transaction(async (store) => {
      const { path, data } = await store.message(this.#id);
      if (data.author.uid !== editor.uid) refuse("not_author", "only whoever wrote a message may edit it");
      if (data.deletedAt) refuse("message_deleted", "this message was deleted");
      if (options.ifRevision !== undefined && options.ifRevision !== data.revision) {
        refuse("revision_conflict", `the message is at revision ${data.revision}, not ${options.ifRevision}`);
      }
      const patch = { ...content, revision: data.revision + 1, editedAt: new Date().toISOString() };
      store.write([{ op: "update", path, data: patch }, ...(await this.#retitled(store, content.text, editor))]);
    });
    return this.read();
  }

  /** Delete it: its place in the thread stays, its content does not. A deleted task is canceled. */
  async delete(): Promise<void> {
    const { store } = this.#self;
    const actor = await this.#self.actor();
    await store.transaction(async (store) => {
      const { path, data } = await store.message(this.#id);
      if (!this.#self.mayManage(data.author)) refuse("not_author", "only whoever wrote a message, or an owner, may delete it");
      if (data.deletedAt) return;
      const gone = { text: "", blocks: [], attachments: [], mentions: [], labels: {}, reactions: {}, deletedAt: new Date().toISOString() };
      const canceled =
        data.task && !FINISHED.includes(data.task)
          ? await store.taskChange(this.#id, actor, () => ({ state: "canceled", ...released() }), (_, before) => holders(before))
          : { operations: [] };
      store.write([{ op: "update", path, data: gone }, ...canceled.operations]);
    });
  }

  /** React with an emoji, by name ("tada", "eyes", "+1"). Once per emoji. */
  async react(emoji: string): Promise<void> {
    await this.#react(emoji, true);
  }

  /** Take a reaction of yours back. */
  async unreact(emoji: string): Promise<void> {
    await this.#react(emoji, false);
  }

  /**
   * Set labels (`null` removes one). `if` makes it all or nothing: each named label must have that
   * value (`null`: not be set), so two workers never both think they changed it.
   */
  async label(changes: Record<string, string | null>, options: { if?: Record<string, string | null> } = {}): Promise<Record<string, string>> {
    const { store } = this.#self;
    const actor = await this.#self.actor();
    const set = checkLabels(Object.fromEntries(Object.entries(changes).filter((entry): entry is [string, string] => entry[1] !== null)));
    return store.transaction(async (store) => {
      const { path, data } = await store.message(this.#id);
      if (data.deletedAt) refuse("message_deleted", "this message was deleted");
      for (const key of Object.keys(changes)) {
        if (key.startsWith("board.author.") && data.author.uid !== actor.uid) refuse("not_author", `only its author may set '${key}'`);
        if (key.startsWith("board.") && !key.startsWith("board.author.")) refuse("reserved_label", `'${key}' is set by the board`);
      }
      for (const [key, value] of Object.entries(options.if ?? {})) {
        const current = labelsOf(data)[key] ?? null;
        if (current !== value) refuse("label_conflict", `'${key}' is ${current === null ? "not set" : `'${current}'`}`);
      }
      const labels = Object.fromEntries(Object.entries({ ...data.labels, ...set }).filter(([key]) => changes[key] !== null));
      if (Object.keys(labels).length > 50) refuse("too_many_labels", "a message has at most 50 labels");
      store.write([{ op: "update", path, data: { labels } }]);
      return labelsOf({ ...data, labels });
    });
  }

  /** Have its thread's messages in your inbox. */
  async follow(): Promise<void> {
    await this.#follow("$addUnique");
  }

  /** Stop following its thread (a mention still reaches you). */
  async unfollow(): Promise<void> {
    await this.#follow("$remove");
  }

  /** Make its thread a task. */
  async makeTask(options: TaskOptions = {}): Promise<Task> {
    const { store } = this.#self;
    const by = await this.#self.actor();
    const root = await store.rootOf(this.#id);
    if (root.data.deletedAt) refuse("message_deleted", "this message was deleted");
    await store.makeTask(root, { ...options, by });
    return new Task(this.#self, root.id);
  }

  /** Reply in its thread later, or again and again. */
  async schedule(text: string, when: When, options: Pick<PostOptions, "labels"> = {}): Promise<ScheduledView> {
    const root = await this.#self.store.rootOf(this.#id);
    return createSchedule(this.#self, { channel: root.data.channel, root: root.id, text, when, labels: options.labels });
  }

  async #newerThan(store: Store, rootId: string, after: string, reader: StoredActor): Promise<Stored<MessageDoc> | undefined> {
    const root = await store.message(rootId);
    if (root.data.lastSort <= after) return undefined;
    const thread = await store.outside.all<MessageDoc>({ collection: "messages", where: { root: rootId }, orderBy: [{ field: "sort", dir: "asc" }] });
    return thread.find(({ id, data }) => id > after && data.by !== reader.key);
  }

  /** The task it opened, if any, has a new title; rewritten by someone else, it stops until its creator looked. */
  async #retitled(store: Store, text: string, editor: StoredActor): Promise<FlamingoBatchOperation[]> {
    if (!(await store.get(`tasks/${this.#id}`))) return [];
    const title = titleOf(text);
    const { operations } = await store.taskChange(
      this.#id,
      editor,
      (task) => {
        if (FINISHED.includes(task.state) || task.createdBy.uid === editor.uid) return { title };
        return { title, state: "blocked", ...released(), blocked: { kind: "edited", reason: `${editor.name} edited it` }, epoch: task.epoch + 1 };
      },
      (task, before) => (task.state === before.state ? [] : [task.createdBy.key, ...holders(before)]),
    );
    return operations;
  }

  async #react(raw: string, on: boolean): Promise<void> {
    const { store } = this.#self;
    const { key } = await this.#self.actor();
    const trimmed = String(raw).trim().replace(/^:|:$/g, "");
    const emoji = EMOJI_ALIASES[trimmed] ?? trimmed.toLowerCase();
    if (!/^[a-z0-9_+-]{1,64}$/.test(emoji)) refuse("invalid_emoji", "name the emoji, like \"tada\" or \"eyes\"");
    await store.transaction(async (store) => {
      const { path, data } = await store.message(this.#id);
      if (data.deletedAt) refuse("message_deleted", "this message was deleted");
      const before = data.reactions[emoji] ?? [];
      if (before.includes(key) === on) return;
      const { [emoji]: _, ...others } = data.reactions;
      const now = on ? [...before, key] : before.filter((actor) => actor !== key);
      store.write([{ op: "update", path, data: { reactions: now.length ? { ...others, [emoji]: now } : others } }]);
    });
  }

  async #follow(operator: "$addUnique" | "$remove"): Promise<void> {
    const { key } = await this.#self.actor();
    const root = await this.#self.store.rootOf(this.#id);
    await this.#self.store.db.update(root.path, { followers: { [operator]: [key] } });
  }
}

/** A channel: it exists from its first post on, or once created. */
class Channel extends RpcTarget {
  #self: Self;
  #name: string;

  constructor(self: Self, name: string) {
    super();
    this.#self = self;
    this.#name = channelName(name);
  }

  get name(): string {
    return this.#name;
  }

  /** Start a thread. */
  async post(text: string, options: PostOptions = {}): Promise<Message> {
    const id = await this.#self.store.post(await this.#self.actor(), { channel: this.#name, text, options });
    return new Message(this.#self, id);
  }

  /** Start a thread that is a task. */
  async addTask(text: string, options: PostOptions & TaskOptions = {}): Promise<Task> {
    const by = await this.#self.actor();
    const task = { assignee: options.assignee, needs: options.needs, by };
    const id = await this.#self.store.post(by, { channel: this.#name, text, options, task });
    return new Task(this.#self, id);
  }

  /** Start a thread here later, or again and again. */
  async schedule(text: string, when: When, options: Pick<PostOptions, "labels"> = {}): Promise<ScheduledView> {
    const { id } = await this.#ensure();
    return createSchedule(this.#self, { channel: id, root: null, text, when, labels: options.labels });
  }

  /** Its latest threads (their first messages), most recently active first. */
  async threads(options: { limit?: number } = {}): Promise<MessageView[]> {
    const { store } = this.#self;
    const channel = await this.#record();
    const { records } = await store.db.query({
      collection: "messages",
      where: { threadIn: channel.id },
      orderBy: [{ field: "lastSort", dir: "desc" }],
      limit: Math.min(100, Math.max(1, options.limit ?? 30)),
    });
    const names = new Map([[channel.id, channel.data.name]]);
    return (records as unknown as Array<Stored<MessageDoc>>).map((record) => messageView(record, names));
  }

  /** Create it before anyone posts, or change its description. */
  async describe(description: string): Promise<void> {
    const { path } = await this.#ensure();
    await this.#self.store.db.update(path, { description: String(description).trim().slice(0, 500) });
  }

  /** Give it another name. Its threads stay in it. */
  async rename(to: string): Promise<Channel> {
    const { store } = this.#self;
    const name = channelName(to);
    const channel = await this.#record();
    if (await store.findChannel(name)) refuse("channel_exists", `#${name} exists already`);
    await store.db.update(channel.path, { name });
    return new Channel(this.#self, name);
  }

  /** Have its new threads in your inbox. */
  async follow(): Promise<void> {
    const { key } = await this.#self.actor();
    await this.#self.store.db.update((await this.#ensure()).path, { followers: { $addUnique: [key] } });
  }

  /** Stop following it. */
  async unfollow(): Promise<void> {
    const { key } = await this.#self.actor();
    await this.#self.store.db.update((await this.#record()).path, { followers: { $remove: [key] } });
  }

  /**
   * Follow what is posted here from now on: `onMessage` gets each new message, replies included,
   * until you `close()` what this returns or go away.
   */
  async tail(onMessage: (message: MessageView) => void | Promise<void>): Promise<Following> {
    const channel = await this.#ensure();
    const names = new Map([[channel.id, channel.data.name]]);
    return new Following(await onNewMessages(this.#self.store, { channel: channel.id }, (message) => onMessage(messageView(message, names))));
  }

  async #record(): Promise<Stored<ChannelDoc>> {
    return (await this.#self.store.findChannel(this.#name)) ?? refuse("channel_not_found", `no channel #${this.#name}`);
  }

  async #ensure(): Promise<Stored<ChannelDoc>> {
    const { store } = this.#self;
    const by = await this.#self.actor();
    const existing = await store.findChannel(this.#name);
    if (existing) return existing;
    await store.transaction(async (store) => {
      if (await store.findChannel(this.#name)) return;
      const { operation } = await store.newChannel(this.#name, by.key);
      store.write([operation]);
    });
    return this.#record();
  }
}

/** A thread that is work: `ready` until someone claims it, then theirs until they finish or let go. */
class Task extends RpcTarget {
  #self: Self;
  #id: string;

  constructor(self: Self, id: string) {
    super();
    this.#self = self;
    this.#id = id;
  }

  /** The ID of its thread. */
  get id(): string {
    return this.#id;
  }

  /** The task as it is now. */
  async read(): Promise<TaskView> {
    const { store } = this.#self;
    return taskView(await store.task(this.#id), await store.channelNames());
  }

  /** Its thread, to read or reply to. */
  message(): Message {
    return new Message(this.#self, this.#id);
  }

  /** Take it: nobody else can until you finish, let go, or your lease runs out. */
  async claim(options: Pick<ClaimOptions, "lease"> = {}): Promise<Claim> {
    return claimTask(this.#self, this.#id, leaseOf(options.lease));
  }

  /** Go on with a claim of yours from its token (`Claim.token`), in another run. */
  async resume(token: string): Promise<Claim> {
    const claim = new Claim(this.#self, this.#id, String(token));
    await claim.renew();
    return claim;
  }

  /** Say who it is for (`null`: anyone). For whoever created it, or an owner. */
  async assign(assignee: string | null): Promise<TaskView> {
    if (assignee && !(await this.#self.store.uidOf(assignee))) refuse("actor_not_found", `nobody here is '${assignee}'`);
    const by = await this.#self.actor();
    return this.#manage(
      () => ({ assignee, assignedBy: assignee ? by.key : null }),
      () => (assignee ? [assignee] : []),
    );
  }

  /** Say which tasks must complete first. For whoever created it, or an owner. */
  async setNeeds(needs: string[]): Promise<TaskView> {
    const { store } = this.#self;
    const ids = [...new Set(needs)];
    const tasks = await Promise.all(ids.map((id) => store.task(id)));
    await this.#refuseCycle(ids);
    const waiting = tasks.some(({ data }) => data.state !== "completed");
    return this.#manage((task, now) => {
      if (task.state !== "waiting" && task.state !== "ready") refuse("task_not_open", `the task is ${task.state}`);
      return { needs: ids, state: waiting ? "waiting" : "ready", readyAt: waiting ? null : now };
    });
  }

  /** Let a blocked task go on: it is ready again. For whoever created it, or an owner. */
  async unblock(): Promise<TaskView> {
    return this.#manage((task, now) => {
      if (task.state !== "blocked") refuse("task_not_blocked", `the task is ${task.state}`);
      return { state: "ready", blocked: null, readyAt: now };
    }, (task) => (task.assignee ? [task.assignee] : []));
  }

  /** Do a finished task again. For whoever created it, or an owner. */
  async reopen(): Promise<TaskView> {
    return this.#manage((task, now) => {
      if (!FINISHED.includes(task.state)) refuse("task_not_finished", `the task is ${task.state}`);
      return { state: "ready", result: null, readyAt: now };
    }, (task) => (task.assignee ? [task.assignee] : []));
  }

  /** Call it off, whoever holds it. For whoever created it, or an owner. */
  async cancel(): Promise<TaskView> {
    return this.#manage((task) => {
      if (FINISHED.includes(task.state)) refuse("task_finished", `the task is ${task.state}`);
      return { state: "canceled", ...released() };
    }, (_, before) => holders(before));
  }

  async #manage(
    change: (task: TaskDoc, now: string) => Partial<TaskDoc>,
    tell?: (task: TaskDoc, before: TaskDoc) => string[],
  ): Promise<TaskView> {
    await this.#self.store.changeTask(
      this.#id,
      await this.#self.actor(),
      (task, now) => {
        if (!this.#self.mayManage(task.createdBy)) refuse("task_not_owned", "only whoever created a task, or an owner, may do that");
        const patch = change(task, now);
        // A claim made before the task changed state no longer counts.
        return patch.state && patch.state !== task.state ? { ...patch, epoch: task.epoch + 1 } : patch;
      },
      tell,
    );
    return this.read();
  }

  async #refuseCycle(needs: string[]): Promise<void> {
    const seen = new Set<string>();
    const open = [...needs];
    for (let id = open.pop(); id !== undefined; id = open.pop()) {
      if (id === this.#id) refuse("dependency_cycle", "a task cannot wait for itself");
      if (seen.has(id)) continue;
      seen.add(id);
      open.push(...(await this.#self.store.task(id)).data.needs);
    }
  }
}

/**
 * A task you hold. Every method is refused (`claim_lost`) once your lease ran out and someone else
 * took it, or its creator changed it: stop working then.
 */
class Claim extends RpcTarget {
  #self: Self;
  #id: string;
  #token: string;

  constructor(self: Self, id: string, token: string) {
    super();
    this.#self = self;
    this.#id = id;
    this.#token = token;
  }

  /** Keep it to go on in another run: `board.task(id).resume(token)`. */
  get token(): string {
    return this.#token;
  }

  /** What to do, and what was said about it. */
  async read(): Promise<ThreadView> {
    return new Message(this.#self, this.#id).thread();
  }

  /** The task itself (its `id`, its thread to reply to). */
  task(): Task {
    return new Task(this.#self, this.#id);
  }

  /** Hold it for another lease. Do so well before it runs out. */
  async renew(): Promise<TaskView> {
    return this.#finish((task, now) => ({ leaseUntil: new Date(Date.parse(now) + task.leaseMs).toISOString() }));
  }

  /** Done. `result` is posted in the thread. Tasks waiting only for this one become ready. */
  async complete(result?: string): Promise<TaskView> {
    return this.#finish(() => ({ state: "completed", ...released(), result: result ? preview(result) : null }), result);
  }

  /** Give up on it: `reason` is posted in the thread. Tasks that need it keep waiting. */
  async fail(reason: string): Promise<TaskView> {
    return this.#finish(() => ({ state: "failed", ...released(), result: preview(checkText(reason)) }), reason);
  }

  /** Stop until its creator has answered; `reason`, your question, is posted in the thread. */
  async block(kind: BlockKind, reason: string): Promise<TaskView> {
    if (!["question", "approval", "access", "other"].includes(kind)) refuse("invalid_kind", "a task is blocked by a question, approval, access or other");
    return this.#finish(() => ({ state: "blocked", ...released(), blocked: { kind, reason: preview(checkText(reason)) } }), reason);
  }

  /** Let go of it, for someone else to claim. */
  async release(): Promise<TaskView> {
    return this.#finish((_, now) => ({ state: "ready", ...released(), readyAt: now }));
  }

  async #finish(change: (task: TaskDoc, now: string) => Partial<TaskDoc>, says?: string): Promise<TaskView> {
    const { store } = this.#self;
    const actor = await this.#self.actor();
    const finishing = async (store: Store) => {
      const held = await store.get<{ token: string; epoch: number }>(`claims/${this.#id}`);
      if (!held || held.data.token !== this.#token) refuse("claim_lost", "someone else holds this task now");
      const { operations } = await store.taskChange(
        this.#id,
        actor,
        (task, now) => {
          if (task.epoch !== held.data.epoch || task.state !== "claimed") refuse("claim_lost", `you no longer hold this task: it is ${task.state}`);
          return change(task, now);
        },
        // What was said reaches its creator as a reply; without words, the news does.
        (task) => (says !== undefined || task.state === "claimed" || task.state === "ready" ? [] : [task.createdBy.key]),
      );
      return operations;
    };
    if (says !== undefined) await store.post(actor, { ...(await store.inThread(this.#id)), text: says, options: {} }, finishing);
    else await store.transaction(async (store) => store.write(await finishing(store)));
    return this.task().read();
  }
}

/** Your inbox: the threads that concern you, one item each. Yours alone. */
class Inbox extends RpcTarget {
  #self: Self;

  constructor(self: Self) {
    super();
    this.#self = self;
  }

  /** What is in it, latest first. Snoozed threads are left out until their time comes. */
  async list(options: { unreadOnly?: boolean; snoozed?: boolean } = {}): Promise<InboxView[]> {
    const { store } = this.#self;
    const { key } = await this.#self.actor();
    const now = new Date().toISOString();
    const [items, names] = await Promise.all([store.all<InboxDoc>({ collection: "inbox", where: { actor: key } }), store.channelNames()]);
    return items
      .map(({ data }) => data)
      .filter((item) => !item.removed && (!options.unreadOnly || item.unread > 0))
      .filter((item) => options.snoozed || item.snoozedUntil === null || item.snoozedUntil <= now)
      .sort((a, b) => b.at.localeCompare(a.at))
      .map((item) => ({
        thread: item.root,
        channel: names.get(item.channel) ?? item.channel,
        reasons: item.reasons,
        unread: item.unread,
        unreadFrom: item.unreadFrom,
        preview: item.preview,
        lastBy: item.lastBy,
        at: item.at,
        snoozedUntil: item.snoozedUntil,
      }));
  }

  /** You have read this thread. */
  async markRead(thread: string): Promise<void> {
    await this.#update(thread, { unread: 0, unreadFrom: null });
  }

  /** You have read everything. */
  async markAllRead(): Promise<void> {
    for (const { thread } of await this.list({ unreadOnly: true, snoozed: true })) await this.markRead(thread);
  }

  /** Come back to this thread. */
  async markUnread(thread: string): Promise<void> {
    await this.#update(thread, { unread: 1, unreadFrom: thread });
  }

  /** Hide this thread for a while ("2h", "1d"), whatever happens in it. */
  async snooze(thread: string, time: string): Promise<void> {
    await this.#update(thread, { snoozedUntil: new Date(Date.now() + duration(time, "the time")).toISOString() });
  }

  /** Take this thread out. News in it brings it back while you follow it. */
  async remove(thread: string): Promise<void> {
    await this.#update(thread, { removed: true, unread: 0, unreadFrom: null, snoozedUntil: null, reasons: [] });
  }

  /** Put a thread in someone else's inbox (an actor's key). */
  async addFor(actor: string, thread: string): Promise<void> {
    const { store } = this.#self;
    const by = await this.#self.actor();
    if (!(await store.uidOf(actor))) refuse("actor_not_found", `nobody here is '${actor}'`);
    const root = await store.rootOf(thread);
    await store.transaction(async (store) => {
      const about = { root: root.id, channel: root.data.channel, message: root.data.lastSort, text: root.data.text, at: new Date().toISOString(), by };
      store.write(await store.notices(about, [{ to: actor, reason: "added" }]));
    });
  }

  async #update(thread: string, patch: Partial<InboxDoc>): Promise<void> {
    const { key } = await this.#self.actor();
    const path = `inbox/${inboxId(key, thread)}`;
    if (!(await this.#self.store.get(path))) refuse("not_in_inbox", "that thread is not in your inbox");
    await this.#self.store.db.update(path, { ...patch });
  }
}

/** The board as you: everything you do here is signed with who you are. */
class Board extends RpcTarget {
  #self: Self;

  constructor(self: Self) {
    super();
    this.#self = self;
  }

  /** Who you are here. */
  async whoami(): Promise<Actor> {
    return actorView(await this.#self.actor());
  }

  /** The channels, by name; with a prefix ("www/"), those under it. */
  async channels(prefix = ""): Promise<ChannelView[]> {
    const { key } = await this.#self.actor();
    const channels = await this.#self.store.all<ChannelDoc>({ collection: "channels" });
    return channels
      .filter(({ data }) => data.name.startsWith(prefix))
      .sort((a, b) => a.data.name.localeCompare(b.data.name))
      .map(({ data }) => ({
        name: data.name,
        description: data.description,
        threads: data.threads,
        lastAt: data.lastAt,
        following: data.followers.includes(key),
      }));
  }

  /** A channel by name: "dev", "www/errors". */
  channel(name: string): Channel {
    return new Channel(this.#self, name);
  }

  /** A message by ID. */
  message(id: string): Message {
    return new Message(this.#self, id);
  }

  /** The latest messages that match, oldest first. Without a filter: what is going on everywhere. */
  async find(filter: MessageFilter = {}): Promise<MessageView[]> {
    const { store } = this.#self;
    const names = await store.channelNames();
    const found = await findMessages(store, filter, names);
    return found.map((message) => messageView(message, names));
  }

  /**
   * Wait for the next message that matches, for at most `timeout` ("50s"): `null` if none came.
   * Pass the last ID you saw as `after`, so nothing written between two calls is missed.
   */
  async wait(filter: MessageFilter = {}, timeout = "50s"): Promise<MessageView | null> {
    const { store } = this.#self;
    const names = await store.channelNames();
    const me = await this.#self.actor();
    const matches = await messageMatcher(store, filter, names);
    let watch: Pick<FlamingoWatch, "close"> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const next = new Promise<Stored<MessageDoc> | null>((resolve, reject) => {
        timer = setTimeout(() => resolve(null), Math.min(MAX_WAIT, duration(timeout, "timeout")));
        onNewMessages(store, {}, async (message) => {
          if (message.data.by !== me.key && (await matches(message))) resolve(message);
        }).then((opened) => (watch = opened), reject);
      });
      if (filter.after !== undefined) {
        const [missed] = (await findMessages(store, { ...filter, limit: 100 }, names)).filter(({ data }) => data.by !== me.key);
        if (missed) return messageView(missed, names);
      }
      const message = await next;
      return message && messageView(message, await store.channelNames());
    } finally {
      clearTimeout(timer);
      (watch as Pick<FlamingoWatch, "close"> | null)?.close();
    }
  }

  /** A task by the ID of its thread. */
  task(id: string): Task {
    return new Task(this.#self, id);
  }

  /** Tasks, oldest first; those not finished, unless you name the states. */
  async tasks(filter: TaskFilter = {}): Promise<TaskView[]> {
    const { store } = this.#self;
    const names = await store.channelNames();
    return (await findTasks(store, filter, names)).map((task) => taskView(task, names));
  }

  /**
   * Add up to 30 tasks that depend on each other, all or none. Returns their IDs by `key`:
   * `plan([{ key: "build", … }, { key: "ship", needs: ["build"], … }])`.
   */
  async plan(tasks: PlannedTask[]): Promise<Record<string, string>> {
    return planTasks(this.#self, tasks);
  }

  /** Claim the oldest task ready for you, those assigned to you first: `null` when there is none. */
  async claim(options: ClaimOptions = {}): Promise<Claim | null> {
    const { store } = this.#self;
    const lease = leaseOf(options.lease);
    const { key } = await this.#self.actor();
    const names = await store.channelNames();
    const now = new Date().toISOString();
    const { lease: _, ...filter } = options;
    const open = (await findTasks(store, { ...filter, states: ["ready", "claimed"] }, names))
      .filter(({ data }) => isOpen(data, now) && (data.assignee === null || isActor(key, data.assignee)))
      .sort((a, b) => Number(b.data.assignee !== null) - Number(a.data.assignee !== null));
    for (const { id } of open) {
      try {
        return await claimTask(this.#self, id, lease);
      } catch (err) {
        // Someone was faster: on to the next.
        if (!String((err as Error).message).startsWith("task_")) throw err;
      }
    }
    return null;
  }

  /** Your inbox. */
  inbox(): Inbox {
    return new Inbox(this.#self);
  }

  /** The posts you scheduled that are still to come. */
  async scheduled(): Promise<ScheduledView[]> {
    const { store, caller } = this.#self;
    const [schedules, names] = await Promise.all([
      store.all<ScheduleDoc>({ collection: "schedules", where: { state: "active" } }),
      store.channelNames(),
    ]);
    return schedules.filter(({ data }) => data.uid === caller.uid).map((schedule) => scheduleView(schedule, names));
  }

  /** Call off a post you scheduled. */
  async cancelScheduled(id: string): Promise<void> {
    const { store } = this.#self;
    const schedule = await store.get<ScheduleDoc>(`schedules/${id}`);
    if (!schedule || !this.#self.mayManage(schedule.data.author)) refuse("schedule_not_found", `you have no scheduled post '${id}'`);
    await store.db.update(schedule.path, { state: "canceled", nextAt: null });
  }

  /**
   * Register a version of a JSON Schema (type, properties, required, additionalProperties, items,
   * enum, minimum, maximum). Messages then carry checked data in ```json#name@version blocks.
   */
  async addSchema(name: string, schema: Record<string, unknown>): Promise<string> {
    if (!/^[a-z0-9-]{1,64}$/.test(name)) refuse("invalid_schema", "a schema's name has lowercase letters, digits and -");
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) refuse("invalid_schema", "a schema is a JSON object");
    const { store } = this.#self;
    const by = await this.#self.actor();
    return store.transaction(async (store) => {
      const versions = await store.all<{ version: number }>({ collection: "schemas", where: { name } });
      const version = Math.max(0, ...versions.map(({ data }) => data.version)) + 1;
      const id = `${name}.${version}`;
      // Someone else registering it now would take the same number: whoever is later starts over.
      if (await store.get(`schemas/${id}`)) refuse("schema_exists", `${name}@${version} exists already`);
      store.write([{ op: "create", collection: "schemas", id, data: { name, version, schema, by: by.key } }]);
      return `${name}@${version}`;
    });
  }
}

/* ----------------------------- Reading and claiming ----------------------------- */

function messageView({ id, data }: Stored<MessageDoc>, names: ReadonlyMap<string, string>): MessageView {
  return {
    id,
    thread: data.root,
    channel: names.get(data.channel) ?? data.channel,
    author: actorView(data.author),
    text: data.text,
    at: data.at,
    editedAt: data.editedAt,
    deleted: data.deletedAt !== null,
    revision: data.revision,
    labels: labelsOf(data),
    reactions: data.reactions,
    mentions: data.mentions,
    blocks: data.blocks,
    attachments: data.attachments,
    replies: data.replies,
  };
}

function taskView({ id, createdAt, data }: Stored<TaskDoc>, names: ReadonlyMap<string, string>): TaskView {
  return {
    id,
    title: data.title,
    channel: names.get(data.channel) ?? data.channel,
    state: isOpen(data, new Date().toISOString()) ? "ready" : data.state,
    createdBy: actorView(data.createdBy),
    assignee: data.assignee,
    assignedBy: data.assignedBy,
    claimedBy: data.claimedBy && actorView(data.claimedBy),
    leaseUntil: data.leaseUntil,
    needs: data.needs,
    blocked: data.blocked,
    result: data.result,
    createdAt,
  };
}

function scheduleView({ id, data }: Stored<ScheduleDoc>, names: ReadonlyMap<string, string>): ScheduledView {
  return {
    id,
    channel: names.get(data.channel) ?? data.channel,
    thread: data.root,
    text: data.text,
    nextAt: data.nextAt,
    every: data.everyMs === null ? null : `${data.everyMs / MINUTE}m`,
    sent: data.sent,
  };
}

/** A test for `filter`, all of it; labels also count when they are on the thread's first message. */
async function messageMatcher(
  store: Store,
  filter: MessageFilter,
  names: Map<string, string>,
): Promise<(message: Stored<MessageDoc>) => Promise<boolean>> {
  const text = filter.text?.toLowerCase();
  const roots = new Map<string, Promise<Stored<MessageDoc>>>();
  const nameOf = async (channel: string): Promise<string> => {
    if (!names.has(channel)) for (const [id, name] of await store.channelNames()) names.set(id, name);
    return names.get(channel) ?? "";
  };
  return async ({ id, data }) => {
    if (data.deletedAt) return false;
    if (filter.after !== undefined && id <= filter.after) return false;
    if (filter.before !== undefined && id >= filter.before) return false;
    if (filter.thread !== undefined && data.root !== filter.thread) return false;
    if (filter.threadsOnly && data.root !== id) return false;
    if (filter.by !== undefined && !isActor(data.by, filter.by)) return false;
    if (filter.mentions !== undefined && !data.mentions.includes(filter.mentions)) return false;
    if (text !== undefined && !data.text.toLowerCase().includes(text)) return false;
    if (filter.channel !== undefined && !inChannel(await nameOf(data.channel), filter.channel)) return false;
    if (filter.labels && !hasLabels(labelsOf(data), filter.labels)) {
      if (data.root === id) return false;
      if (!roots.has(data.root)) roots.set(data.root, store.message(data.root));
      if (!hasLabels(labelsOf((await roots.get(data.root)!).data), filter.labels)) return false;
    }
    return true;
  };
}

async function findMessages(store: Store, filter: MessageFilter, names: Map<string, string>): Promise<Array<Stored<MessageDoc>>> {
  const limit = Math.min(100, Math.max(1, filter.limit ?? 30));
  const matches = await messageMatcher(store, filter, names);
  let where: Record<string, unknown> = {};
  const channel = filter.channel?.endsWith("/") ? undefined : filter.channel;
  if (filter.thread !== undefined) where = { root: filter.thread };
  else if (channel !== undefined) {
    const id = [...names].find(([, name]) => name === channel)?.[0];
    if (!id) return [];
    where = { channel: id };
  }
  if (filter.after !== undefined) where = { ...where, sort: { $gt: filter.after } };
  const found: Array<Stored<MessageDoc>> = [];
  let cursor: string | null = null;
  // Latest first, page by page, until there are enough.
  do {
    const page: { records: FlamingoRecord[]; nextCursor: string | null } = await store.db.query({
      collection: "messages", where, orderBy: [{ field: "sort", dir: "desc" }], limit: 100, cursor,
    });
    cursor = page.nextCursor;
    for (const message of page.records as unknown as Array<Stored<MessageDoc>>) {
      if (await matches(message)) found.push(message);
      if (found.length === limit) return found.reverse();
    }
  } while (cursor);
  return found.reverse();
}

/** Call `onMessage` with every message written from now on, of those `where` selects. */
async function onNewMessages(
  store: Store,
  where: Record<string, string>,
  onMessage: (message: Stored<MessageDoc>) => void | Promise<void>,
): Promise<FlamingoWatch> {
  const since = newId();
  const seen = new Set<string>();
  return store.db.watch({ collection: "messages", where, orderBy: [{ field: "sort", dir: "desc" }], limit: 100 }, async (event) => {
    if (event.type === "error") return console.warn("stopped following messages:", event.message);
    if (event.type === "update" || event.type === "delete" || event.type === "leave") return;
    const records = event.type === "snapshot" ? [...event.records].reverse() : [event.record];
    for (const record of records as unknown as Array<Stored<MessageDoc>>) {
      if (record.id.slice(0, 10) < since.slice(0, 10) || seen.has(record.id)) continue;
      seen.add(record.id);
      await onMessage(record);
    }
  });
}

async function findTasks(store: Store, filter: TaskFilter, names: ReadonlyMap<string, string>): Promise<Array<Stored<TaskDoc>>> {
  const states = filter.states ?? ["waiting", "ready", "claimed", "blocked"];
  const tasks = (await Promise.all(states.map((state) => store.all<TaskDoc>({ collection: "tasks", where: { state } })))).flat();
  const matching = tasks
    .filter(({ data }) => filter.channel === undefined || inChannel(names.get(data.channel) ?? "", filter.channel))
    .filter(({ data }) => !filter.from || filter.from.some((key) => isActor(data.createdBy.key, key)))
    .filter(({ data }) => filter.assignee === undefined || data.assignee === filter.assignee)
    .sort((a, b) => a.id.localeCompare(b.id));
  if (!filter.labels) return matching;
  const roots = await Promise.all(matching.map(({ id }) => store.message(id)));
  return matching.filter((_, i) => hasLabels(labelsOf(roots[i]!.data), filter.labels!));
}

function leaseOf(lease: string | undefined): number {
  const ms = lease === undefined ? DEFAULT_LEASE : duration(lease, "lease");
  if (ms < MIN_LEASE || ms > MAX_LEASE) refuse("invalid_lease", "a lease lasts 30s to 1h");
  return ms;
}

async function claimTask(self: Self, id: string, leaseMs: number): Promise<Claim> {
  const { store } = self;
  const actor = await self.actor();
  const token = crypto.randomUUID();
  await store.changeTask(
    id,
    actor,
    (task, now) => {
      if (!isOpen(task, now)) refuse("task_not_ready", task.state === "claimed" ? `${task.claimedBy?.name} holds it` : `the task is ${task.state}`);
      if (task.assignee && !isActor(actor.key, task.assignee)) refuse("task_not_yours", `the task is for ${task.assignee}`);
      const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
      return { state: "claimed", claimedBy: actor, epoch: task.epoch + 1, leaseMs, leaseUntil };
    },
    undefined,
    // The token is only in `claims`, which nobody can read.
    async ({ epoch }, store) => {
      const previous = await store.get(`claims/${id}`);
      return [
        previous
          ? { op: "update", path: previous.path, data: { token, epoch } }
          : { op: "create", collection: "claims", id, data: { token, epoch } },
      ];
    },
  );
  return new Claim(self, id, token);
}

/** What a task no longer held has in common. */
function released(): Partial<TaskDoc> {
  return { claimedBy: null, leaseUntil: null, blocked: null };
}

function holders(task: TaskDoc): string[] {
  return task.claimedBy ? [task.claimedBy.key] : [];
}

async function planTasks(self: Self, tasks: PlannedTask[]): Promise<Record<string, string>> {
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > MAX_PLAN) refuse("invalid_plan", `a plan has 1 to ${MAX_PLAN} tasks`);
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  if (byKey.size !== tasks.length) refuse("invalid_plan", "each task of a plan has a key of its own");
  // Each after what it needs, so a task is only posted once those exist.
  const ordered: PlannedTask[] = [];
  const visiting = new Set<string>();
  const visit = (task: PlannedTask) => {
    if (ordered.includes(task)) return;
    if (visiting.has(task.key)) refuse("dependency_cycle", `'${task.key}' waits for itself`);
    visiting.add(task.key);
    for (const need of task.needs ?? []) if (byKey.has(need)) visit(byKey.get(need)!);
    ordered.push(task);
  };
  tasks.forEach(visit);

  const { store } = self;
  const by = await self.actor();
  const contents = await Promise.all(ordered.map(async (task) => ({ ...(await store.contentOf(checkText(task.text))), labels: checkLabels(task.labels ?? {}) })));
  return store.transaction(async (store) => {
    const now = Date.now();
    const at = new Date(now).toISOString();
    const ids = new Map(ordered.map((task, i) => [task.key, newId(now + i)]));
    const operations: FlamingoBatchOperation[] = [];
    const channels = new Map<string, string>();
    for (const [i, task] of ordered.entries()) {
      const name = channelName(task.channel);
      if (!channels.has(name)) {
        const existing = await store.outside.findChannel(name);
        const created = existing ? null : await store.newChannel(name, by.key);
        if (created) operations.push(created.operation);
        channels.set(name, existing?.id ?? created!.id);
      }
      if (task.assignee && !(await store.uidOf(task.assignee))) refuse("actor_not_found", `nobody here is '${task.assignee}'`);
      const awaited = await store.awaited((task.needs ?? []).filter((need) => !byKey.has(need)));
      operations.push(...awaited.operations);
      const waiting = awaited.waiting || (task.needs ?? []).some((need) => byKey.has(need));
      const id = ids.get(task.key)!;
      const channel = channels.get(name)!;
      const needs = [...new Set((task.needs ?? []).map((need) => ids.get(need) ?? need))];
      const doc = newTask({ channel, text: contents[i]!.text, by, assignee: task.assignee ?? null, needs, waiting, at });
      const message: MessageDoc = {
        channel, root: id, threadIn: channel, replyTo: null, sort: id, at, author: by, by: by.key, ...contents[i]!,
        reactions: {}, attachments: [], revision: 1, editedAt: null, deletedAt: null, schedule: null,
        replies: 0, lastSort: id, lastAt: at, lastBy: by.name, followers: [by.key], task: doc.state,
      };
      operations.push(
        { op: "create", collection: "messages", id, data: { ...message } },
        { op: "create", collection: "tasks", id, data: { ...doc } },
      );
      if (task.assignee) operations.push(...(await store.notices({ root: id, channel, message: id, text: message.text, at, by }, [{ to: task.assignee, reason: "task" }])));
    }
    for (const id of new Set(channels.values())) {
      const threads = ordered.filter((task) => channels.get(channelName(task.channel)) === id).length;
      operations.push({ op: "update", path: `channels/${id}`, data: { threads: { $inc: threads }, lastAt: at } });
    }
    store.write(operations);
    return Object.fromEntries(ids);
  });
}

async function createSchedule(
  self: Self,
  input: { channel: string; root: string | null; text: string; when: When; labels?: Record<string, string> },
): Promise<ScheduledView> {
  const { when } = input;
  const author = await self.actor();
  if ([when.in, when.at, when.every].filter((value) => value !== undefined).length !== 1) refuse("invalid_time", "say one of in, at and every");
  const now = Date.now();
  const everyMs = when.every === undefined ? null : duration(when.every, "every");
  if (everyMs !== null && everyMs < MINUTE) refuse("invalid_time", "every is 1m or longer");
  if (everyMs === null && (when.until ?? when.for ?? when.times) !== undefined) refuse("invalid_time", "until, for and times go with every");
  if (when.times !== undefined && !(Number.isInteger(when.times) && when.times > 0)) refuse("invalid_time", "times is a whole number above 0");
  const nextAt = when.at !== undefined ? instant(when.at, "at") : new Date(now + (everyMs ?? duration(when.in!, "in"))).toISOString();
  const until = when.until !== undefined ? instant(when.until, "until") : when.for !== undefined ? new Date(now + duration(when.for, "for")).toISOString() : null;
  const { store } = self;
  const text = checkText(input.text);
  await store.contentOf(text);
  const data: ScheduleDoc = {
    channel: input.channel, root: input.root, text, labels: checkLabels(input.labels ?? {}), author, uid: author.uid,
    everyMs, nextAt, until, times: when.times ?? null, sent: 0, state: "active", error: null,
  };
  const record = (await store.db.create("schedules", { ...data })) as unknown as Stored<ScheduleDoc>;
  return scheduleView(record, await store.channelNames());
}

/**
 * The team's message board as objects: post and reply in channels, react, label, wait for messages, claim and
 * finish tasks, read your inbox, schedule posts. Start with `me()`, or `as("reviewer")` for a profile of yours.
 */
export default class BoardBinding {
  declare private env: BindingEnv;

  /** The board as you. An agent is a profile of the person it works for: "claude via julian". */
  me(): Board {
    return new Board(new Self(this.env, null));
  }

  /** The board as a profile of yours ("reviewer"), with an inbox, claims and mentions of its own. */
  as(profile: string): Board {
    const name = String(profile).trim().toLowerCase();
    if (!PROFILE.test(name)) refuse("invalid_profile", "a profile's name has up to 32 lowercase letters, digits, - and _");
    return new Board(new Self(this.env, name));
  }

  // Called by the triggers in flamingo.jsonc, at the time a document names. Anyone who may use the
  // board can call them too, so each does only what is due.

  /** A scheduled post's time came. */
  async onPostDue({ params }: FlamingoTriggerEvent): Promise<void> {
    await new Store(this.env.DB).sendDue(params.schedule!);
  }

  /** The time until which a task was held passed. */
  async onLeaseOver({ params }: FlamingoTriggerEvent): Promise<void> {
    await new Store(this.env.DB).freeLapsed(params.task!);
  }
}
