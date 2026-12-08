// flamingo:bindings/Tracker: the issue tracker as objects, for agents (`env.Tracker` in code_execute).
//
// Teams, cycles and issues come back as live objects, so agent code calls methods on what it got:
//
//   const cycle = env.Tracker.team("ENG").cycle();   // pipelined: nothing awaited yet
//   for (const issue of await cycle.issues()) ...
//   await env.Tracker.issue("ENG-104").comment("Picked up by the release agent");
//
// A binding is trusted server code: `this.env.DB` reads and writes with no Security Rules, so what
// a caller may do is decided here, from `this.env.CALLER`. Flamingo erases the types (it never
// checks them) and shows agents the declarations they make: annotate what agents call.
// `BindingEnv`, `FlamingoDatabase`, `FlamingoCaller` and `FlamingoRecord` are the declarations
// `code_describe({ name: "DB" })` gives.
import { RpcTarget } from "cloudflare:workers";

type Status = "backlog" | "todo" | "in_progress" | "in_review" | "done" | "canceled";

/** An issue at a glance. */
interface IssueSummary {
  identifier: string;
  title: string;
  status: Status;
  /** 1 (urgent) to 4 (low). */
  priority: number;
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
interface NewIssue {
  description?: string;
  status?: Status;
  priority?: 1 | 2 | 3 | 4;
  assignee?: string;
  estimate?: number;
  labels?: string[];
  projectId?: string;
  cycleId?: string;
}

const OPEN: Status[] = ["backlog", "todo", "in_progress", "in_review"];
const CLOSED: Status[] = ["done", "canceled"];

/** Owners and developers lead: they may close anyone's issue. */
function isLead(caller: FlamingoCaller): boolean {
  return caller.roles.includes("owner") || caller.roles.includes("developer");
}

/** How the tracker names whoever calls (as the page does: `site.viewer.name`). */
function nameOf(caller: FlamingoCaller): string {
  return caller.name ?? caller.uid ?? "Anonymous";
}

/** An agent's comments name the agent and the person it works for. */
function authorOf(caller: FlamingoCaller): string {
  return caller.agent ? `${caller.agent.name ?? "Agent"} for ${nameOf(caller)}` : nameOf(caller);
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

  get identifier(): string { return this.#data.identifier; }
  get title(): string { return this.#data.title; }
  get status(): Status { return this.#data.status; }
  /** 1 (urgent) to 4 (low). */
  get priority(): number { return this.#data.priority; }
  get assignee(): string | null { return this.#data.assignee || null; }
  get estimate(): number { return this.#data.estimate ?? 0; }

  /** Everything above in one plain object (one round trip, where each getter is one). */
  summary(): IssueSummary {
    const { identifier, title, status, priority } = this.#data;
    return { identifier, title, status, priority, assignee: this.assignee, estimate: this.estimate };
  }

  /** Move to another status. Closing (`done`, `canceled`) is for its assignee or a lead (owner, developer). */
  async move(status: Status): Promise<void> {
    if (!OPEN.includes(status) && !CLOSED.includes(status)) {
      throw new Error(`unknown status '${status}' (one of ${[...OPEN, ...CLOSED].join(", ")})`);
    }
    if (CLOSED.includes(status) && !isLead(this.#env.CALLER) && this.assignee !== nameOf(this.#env.CALLER)) {
      throw new Error(`${this.identifier} is assigned to ${this.assignee ?? "nobody"}: only they or a lead may close it`);
    }
    await this.#write({ status });
  }

  /** Assign to someone by name, or to nobody (`null`). */
  async assign(name: string | null): Promise<void> {
    await this.#write({ assignee: name ?? "" });
  }

  async comment(body: string): Promise<void> {
    await this.#env.DB.create(`${this.#record.path}/comments`, { author: authorOf(this.#env.CALLER), body });
  }

  /** The comments, oldest first. */
  async comments(): Promise<IssueComment[]> {
    const records = await all(this.#env.DB, { collection: `${this.#record.path}/comments` });
    return records
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => ({ author: String(r.data.author ?? "Anonymous"), body: String(r.data.body), at: r.createdAt }));
  }

  get #data(): IssueSummary & { estimate?: number } {
    return this.#record.data as unknown as IssueSummary;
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

  /** File a new issue ("ENG-110", ...), assigned to you unless `fields.assignee` says otherwise. */
  async file(title: string, fields: NewIssue = {}): Promise<Issue> {
    // Mint the number atomically, as the page does.
    const team = await this.#env.DB.update(this.#record.path, { nextNumber: { $inc: 1 } });
    const number = Number(team.data.nextNumber) - 1;
    const record = await this.#env.DB.create("issues", {
      status: "todo",
      priority: 3,
      assignee: nameOf(this.#env.CALLER),
      projectId: "",
      cycleId: "",
      labels: [],
      estimate: 1,
      description: "",
      ...fields,
      title,
      teamId: this.#record.id,
      number,
      identifier: `${this.key}-${number}`,
    });
    return new Issue(this.#env, record);
  }
}

/**
 * The issue tracker as objects. Methods return live objects (Team, Cycle, Issue): call their
 * methods directly, and chain calls without awaiting in between to pipeline them.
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
      where: { assignee: nameOf(this.env.CALLER), status: { $in: OPEN } },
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
