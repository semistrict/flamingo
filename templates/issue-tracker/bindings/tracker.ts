// flamingo:bindings/TRACKER: the issue tracker as objects, for people and agents alike. The page
// writes through it (`(await db.env()).TRACKER`), and so does agents' code (`env.TRACKER` in
// code_execute): the same rules (who may close or delete an issue, how numbers are minted) for both.
//
// Teams, cycles and issues come back as live objects, so callers call methods on what they got:
//
//   const cycle = env.TRACKER.team("ENG").cycle();   // pipelined: nothing awaited yet
//   for (const issue of await cycle.issues()) ...
//   await env.TRACKER.issue("ENG-104").comment("Picked up by the release agent");
//
// A binding is trusted server code: `this.env.DB` reads and writes with no Security Rules, so what
// a caller may do is decided here, from `this.env.CALLER`. Flamingo erases the types (it never
// checks them) and shows agents the declarations they make: annotate what agents call.
// `BindingEnv`, `FlamingoDatabase`, `FlamingoCaller` and `FlamingoRecord` are the declarations
// `code_describe({ name: "DB" })` gives.
import { RpcTarget } from "cloudflare:workers";

export type Status = "backlog" | "todo" | "in_progress" | "in_review" | "done" | "canceled";

/** Someone in the organization: `{ $user: "caller" }` is you, `env.DB.people()` lists everyone. */
export interface Person {
  $user: string;
  /** Flamingo fills it in. */
  name?: string;
}

/** An issue at a glance. */
interface IssueSummary {
  identifier: string;
  title: string;
  status: Status;
  /** 1 (urgent) to 4 (low); 0: none. */
  priority: number;
  /** Who it is for, by name. */
  assignee: string | null;
  estimate: number;
}

interface IssueComment {
  author: string;
  body: string;
  /** When it was written (ISO 8601). */
  at: string;
}

/** Issue counts and estimate points of a cycle (canceled issues left out). */
interface CycleProgress {
  issues: number;
  done: number;
  points: number;
  pointsDone: number;
}

/** What `Team.file()` takes besides the title. */
export interface NewIssue {
  description?: string;
  status?: Status;
  /** 1 (urgent) to 4 (low); 0: none. */
  priority?: 0 | 1 | 2 | 3 | 4;
  /** Who it is for (`null`: nobody); you, if left out. Someone who is not in the organization has only a name. */
  assignee?: Person | string | null;
  /** Points; `null`: not estimated. */
  estimate?: number | null;
  /** Label IDs. */
  labels?: string[];
  /** Project and cycle IDs ("": none). */
  projectId?: string;
  cycleId?: string;
}

/** What `Issue.edit()` changes: any of these. A new status follows `move()`'s rule. */
export interface IssueChanges extends NewIssue {
  title?: string;
}

const OPEN: Status[] = ["backlog", "todo", "in_progress", "in_review"];
const CLOSED: Status[] = ["done", "canceled"];
/** Most comments `Issue.delete()` removes with its issue (one batch holds 100 operations). */
const MAX_DELETED_COMMENTS = 99;

/** Owners lead: they may close anyone's issue. */
function isLead(caller: FlamingoCaller): boolean {
  return caller.roles.includes("owner") || caller.roles.includes("admin");
}

/** How the tracker names whoever calls (as the page does: `site.viewer.name`). */
function nameOf(caller: FlamingoCaller): string {
  return caller.name ?? caller.uid ?? "Anonymous";
}

/** Whoever calls, as an issue's assignee. A service is nobody in the organization, and has only a name. */
function personOf(caller: FlamingoCaller): Person | string {
  return caller.uid && caller.principalType !== "service" ? { $user: caller.uid } : nameOf(caller);
}

/** Whether an issue is the caller's. The samples' assignees are only names. */
function isFor(caller: FlamingoCaller, assignee: unknown): boolean {
  if (isPerson(assignee)) return assignee.$user === caller.uid;
  return assignee === nameOf(caller);
}

function isPerson(value: unknown): value is Person {
  return typeof (value as Person | null)?.$user === "string";
}

/** What Flamingo says of who wrote a comment, or the name that a sample has: "Coder for Ada". */
function authorName(author: { name?: string; agentName?: string } | string | undefined): string {
  if (typeof author === "string") return author;
  const name = author?.name ?? "Anonymous";
  return author?.agentName ? `${author.agentName} for ${name}` : name;
}

/**
 * `changes` as fields of an issue, checked: callers are people's pages and agents' code, so
 * nothing but these fields, with these types, gets written.
 */
function issueFields(changes: IssueChanges): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const text = (key: string, value: unknown, { required = false } = {}) => {
    if (typeof value !== "string" || (required && !value.trim())) throw new Error(`${key} must be ${required ? "non-empty " : ""}text`);
    fields[key] = required ? value.trim() : value;
  };
  for (const [key, value] of Object.entries(changes ?? {})) {
    if (value === undefined) continue;
    switch (key) {
      case "title":
        text(key, value, { required: true });
        break;
      case "description":
      case "projectId":
      case "cycleId":
        text(key, value);
        break;
      case "assignee":
        // Flamingo itself checks that a person belongs to the organization, and adds the name.
        if (isPerson(value)) fields.assignee = { $user: value.$user };
        else if (value === null || typeof value === "string") fields.assignee = value?.trim() || null;
        else throw new Error('assignee is a person ({ $user: "usr_..." }), a name, or null for nobody');
        break;
      case "status":
        if (!OPEN.includes(value as Status) && !CLOSED.includes(value as Status)) {
          throw new Error(`unknown status '${value}' (one of ${[...OPEN, ...CLOSED].join(", ")})`);
        }
        fields.status = value;
        break;
      case "priority":
        if (![0, 1, 2, 3, 4].includes(value as number)) throw new Error("priority is 1 (urgent) to 4 (low), or 0 (none)");
        fields.priority = value;
        break;
      case "estimate":
        if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
          throw new Error("estimate is a number of points, or null");
        }
        fields.estimate = value;
        break;
      case "labels":
        if (!Array.isArray(value) || value.some((l) => typeof l !== "string")) throw new Error("labels is a list of label IDs");
        fields.labels = [...new Set(value)];
        break;
      default:
        throw new Error(`an issue has no field '${key}' you can set`);
    }
  }
  return fields;
}

/** Every record a query matches, page by page. */
async function all(db: FlamingoDatabase, query: Omit<FlamingoQuery, "limit" | "cursor">): Promise<FlamingoRecord[]> {
  const records: FlamingoRecord[] = [];
  let cursor: string | null = null;
  do {
    const page = await db.query({ ...query, limit: 100, cursor });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

class Issue extends RpcTarget {
  #env: BindingEnv;
  #record: FlamingoRecord;

  constructor(env: BindingEnv, record: FlamingoRecord) {
    super();
    this.#env = env;
    this.#record = record;
  }

  /** Its document ID (`issues/<id>`). */
  get id(): string { return this.#record.id; }
  get identifier(): string { return this.#data.identifier; }
  get title(): string { return this.#data.title; }
  get status(): Status { return this.#data.status; }
  /** 1 (urgent) to 4 (low); 0: none. */
  get priority(): number { return this.#data.priority; }
  /** Who it is for, by name. */
  get assignee(): string | null {
    const { assignee } = this.#record.data;
    return (isPerson(assignee) ? (assignee.name ?? assignee.$user) : (assignee as string | null)) || null;
  }
  get estimate(): number { return this.#data.estimate ?? 0; }

  /** Everything above in one plain object (one round trip, where each getter is one). */
  summary(): IssueSummary {
    const { identifier, title, status, priority } = this.#data;
    return { identifier, title, status, priority, assignee: this.assignee, estimate: this.estimate };
  }

  /** Move to another status. Closing (`done`, `canceled`) is for its assignee or a lead (owner). */
  async move(status: Status): Promise<void> {
    await this.edit({ status });
  }

  /** Assign to someone (`{ $user: "caller" }` is you), or to nobody (`null`). */
  async assign(assignee: Person | string | null): Promise<void> {
    await this.edit({ assignee });
  }

  /**
   * Change any of its fields at once (title, description, status, priority, assignee, estimate,
   * labels, project, cycle). A new status follows `move()`'s rule.
   */
  async edit(changes: IssueChanges): Promise<void> {
    const fields = issueFields(changes);
    if (fields.status !== undefined && fields.status !== this.status) this.#mayMoveTo(fields.status as Status);
    if (Object.keys(fields).length > 0) await this.#write(fields);
  }

  /** Delete it with its comments, all at once. Deleting is for whoever filed it, or a lead. */
  async delete(): Promise<void> {
    const caller = this.#env.CALLER;
    if (!isLead(caller) && (!caller.uid || this.#record.data.reporterId !== caller.uid)) {
      throw new Error(`only whoever filed ${this.identifier}, or a lead, may delete it`);
    }
    const comments = await all(this.#env.DB, { collection: `${this.#record.path}/comments` });
    if (comments.length > MAX_DELETED_COMMENTS) {
      throw new Error(`${this.identifier} has ${comments.length} comments: delete at most ${MAX_DELETED_COMMENTS} with it`);
    }
    await this.#env.DB.batch([
      ...comments.map((c) => ({ op: "delete" as const, path: c.path })),
      { op: "delete" as const, path: this.#record.path, ifVersion: this.#record.version },
    ]);
  }

  /** Comment as yourself (an agent's comments name the agent and the person it works for). */
  async comment(body: string): Promise<void> {
    if (typeof body !== "string" || !body.trim()) throw new Error("a comment needs text");
    await this.#env.DB.create(`${this.#record.path}/comments`, { author: { $actor: "caller" }, body: body.trim() });
  }

  /** The comments, oldest first. */
  async comments(): Promise<IssueComment[]> {
    const records = await all(this.#env.DB, { collection: `${this.#record.path}/comments` });
    return records
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => ({ author: authorName(r.data.author as string | undefined), body: String(r.data.body), at: r.createdAt }));
  }

  get #data(): IssueSummary & { estimate?: number } {
    return this.#record.data as unknown as IssueSummary;
  }

  /** Throws unless the caller may move it to `status`: closing is for its assignee or a lead. */
  #mayMoveTo(status: Status): void {
    if (CLOSED.includes(status) && !isLead(this.#env.CALLER) && !isFor(this.#env.CALLER, this.#record.data.assignee)) {
      throw new Error(`${this.identifier} is assigned to ${this.assignee ?? "nobody"}: only they or a lead may close it`);
    }
  }

  // Only if nobody (a person in the page, another agent) changed the issue since it was read.
  async #write(patch: Record<string, unknown>): Promise<void> {
    this.#record = await this.#env.DB.update(this.#record.path, patch, { ifVersion: this.#record.version });
  }
}

class Cycle extends RpcTarget {
  #env: BindingEnv;
  #record: FlamingoRecord;

  constructor(env: BindingEnv, record: FlamingoRecord) {
    super();
    this.#env = env;
    this.#record = record;
  }

  get name(): string { return String(this.#record.data.name); }
  get startsAt(): string { return String(this.#record.data.startsAt); }
  get endsAt(): string { return String(this.#record.data.endsAt); }

  /** Its issues, most urgent first; only open ones with `{ open: true }`. */
  async issues({ open = false }: { open?: boolean } = {}): Promise<Issue[]> {
    return (await this.#issueRecords(open)).map((r) => new Issue(this.#env, r));
  }

  async progress(): Promise<CycleProgress> {
    const issues = (await all(this.#env.DB, { collection: "issues", where: { cycleId: this.#record.id } }))
      .map((r) => r.data as unknown as IssueSummary)
      .filter((d) => d.status !== "canceled");
    const done = issues.filter((d) => d.status === "done");
    const points = (list: IssueSummary[]) => list.reduce((sum, d) => sum + (d.estimate ?? 0), 0);
    return { issues: issues.length, done: done.length, points: points(issues), pointsDone: points(done) };
  }

  /** The team's cycle after this one, or `null`. */
  async next(): Promise<Cycle | null> {
    const next = await this.#nextRecord();
    return next ? new Cycle(this.#env, next) : null;
  }

  /** Move every open issue into the next cycle, all at once; returns their identifiers. */
  async carryOver(): Promise<string[]> {
    const next = await this.#nextRecord();
    if (!next) throw new Error(`${this.name} is the team's last cycle: plan the next one first`);
    const open = await this.#issueRecords(true);
    if (open.length > 100) throw new Error(`${open.length} open issues: carry over at most 100 at once`);
    if (open.length > 0) {
      await this.#env.DB.batch(
        open.map((r) => ({ op: "update" as const, path: r.path, data: { cycleId: next.id }, ifVersion: r.version })),
      );
    }
    return open.map((r) => String(r.data.identifier));
  }

  #issueRecords(open: boolean): Promise<FlamingoRecord[]> {
    const where = { cycleId: this.#record.id, ...(open ? { status: { $in: OPEN } } : {}) };
    return all(this.#env.DB, { collection: "issues", where, orderBy: [{ field: "priority" }] });
  }

  async #nextRecord(): Promise<FlamingoRecord | null> {
    const later = await all(this.#env.DB, {
      collection: "cycles",
      where: { teamId: this.#record.data.teamId, startsAt: { $gt: this.#record.data.endsAt } },
      orderBy: [{ field: "startsAt" }],
    });
    return later[0] ?? null;
  }
}

class Team extends RpcTarget {
  #env: BindingEnv;
  #record: FlamingoRecord;

  constructor(env: BindingEnv, record: FlamingoRecord) {
    super();
    this.#env = env;
    this.#record = record;
  }

  /** "ENG", "DES", ... */
  get key(): string { return String(this.#record.data.key); }
  get name(): string { return String(this.#record.data.name); }

  /** The active cycle, or `null`. */
  async cycle(): Promise<Cycle | null> {
    const [active] = await all(this.#env.DB, { collection: "cycles", where: { teamId: this.#record.id, active: true } });
    return active ? new Cycle(this.#env, active) : null;
  }

  /** Its issues, by number; only those with one of `statuses` if given. */
  async issues(statuses?: Status[]): Promise<Issue[]> {
    const where = { teamId: this.#record.id, ...(statuses ? { status: { $in: statuses } } : {}) };
    const records = await all(this.#env.DB, { collection: "issues", where, orderBy: [{ field: "number" }] });
    return records.map((r) => new Issue(this.#env, r));
  }

  /**
   * File a new issue ("ENG-110", ...), assigned to you unless `fields.assignee` says otherwise.
   * Its number is minted here, never by the caller: no two issues share an identifier.
   */
  async file(title: string, fields: NewIssue = {}): Promise<Issue> {
    const checked = issueFields({ ...fields, title });
    // An atomic increment: concurrent filers each get a number of their own.
    const team = await this.#env.DB.update(this.#record.path, { nextNumber: { $inc: 1 } });
    const number = Number(team.data.nextNumber) - 1;
    const record = await this.#env.DB.create("issues", {
      status: "todo",
      priority: 3,
      assignee: personOf(this.#env.CALLER),
      projectId: "",
      cycleId: "",
      labels: [],
      estimate: 1,
      description: "",
      ...checked,
      teamId: this.#record.id,
      number,
      identifier: `${this.key}-${number}`,
      reporter: nameOf(this.#env.CALLER),
      reporterId: this.#env.CALLER.uid ?? "",
    });
    return new Issue(this.#env, record);
  }
}

/**
 * The issue tracker as objects: teams, cycles and issues whose methods you call (file, edit, move, assign,
 * comment, delete, carry over a cycle). Chain calls without awaiting in between to pipeline them.
 */
export default class Tracker {
  declare private env: BindingEnv;

  /** A team by key ("ENG", "DES"). */
  async team(key: string): Promise<Team> {
    const [record] = await all(this.env.DB, { collection: "teams", where: { key: String(key).toUpperCase() } });
    if (!record) throw new Error(`no team '${key}'`);
    return new Team(this.env, record);
  }

  /** An issue by identifier ("ENG-104"). */
  async issue(identifier: string): Promise<Issue> {
    const [record] = await all(this.env.DB, { collection: "issues", where: { identifier: String(identifier).toUpperCase() } });
    if (!record) throw new Error(`no issue '${identifier}'`);
    return new Issue(this.env, record);
  }

  /** Open issues assigned to you, most urgent first. */
  async mine(): Promise<Issue[]> {
    const records = await all(this.env.DB, {
      collection: "issues",
      where: { assignee: { $in: [personOf(this.env.CALLER), nameOf(this.env.CALLER)] }, status: { $in: OPEN } },
      orderBy: [{ field: "priority" }],
    });
    return records.map((r) => new Issue(this.env, r));
  }

  /** Full-text search over identifiers, titles and descriptions (at most 25). */
  async search(text: string): Promise<Issue[]> {
    const { records } = await this.env.DB.query({ collection: "issues", search: { query: String(text) }, limit: 25 });
    return records.map((r) => new Issue(this.env, r));
  }
}
