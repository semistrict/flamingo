// flamingo:bindings/Tracker: the issue tracker as objects, for agents (`env.Tracker` in code_execute).
//
// Teams, cycles and issues come back as live objects, so agent code calls methods on what it got:
//
//   const cycle = env.Tracker.team("ENG").cycle();   // pipelined: nothing awaited yet
//   for (const issue of await cycle.issues()) ...
//   await env.Tracker.issue("ENG-104").comment("Picked up by the release agent");
//
// A binding is trusted server code: `this.env.DB` reads and writes with no Security Rules, so what
// a caller may do is decided here, from `this.env.CALLER`.
import { RpcTarget } from "cloudflare:workers";

const OPEN = ["backlog", "todo", "in_progress", "in_review"];
const CLOSED = ["done", "canceled"];

/** Owners and developers lead: they may close anyone's issue. */
function isLead(caller) {
  return caller.roles.includes("owner") || caller.roles.includes("developer");
}

/** How the tracker names whoever calls (as the page does: `site.viewer.name`). */
function nameOf(caller) {
  return caller.name ?? caller.uid ?? "Anonymous";
}

/** An agent's comments name the agent and the person it works for. */
function authorOf(caller) {
  return caller.agent ? `${caller.agent.name ?? "Agent"} for ${nameOf(caller)}` : nameOf(caller);
}

/** Every record a query matches, page by page. */
async function all(db, query) {
  const records = [];
  let cursor = null;
  do {
    const page = await db.query({ ...query, limit: 100, cursor });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

class Issue extends RpcTarget {
  #env;
  #record;

  constructor(env, record) {
    super();
    this.#env = env;
    this.#record = record;
  }

  get identifier() { return this.#record.data.identifier; }
  get title() { return this.#record.data.title; }
  get status() { return this.#record.data.status; }
  get priority() { return this.#record.data.priority; }
  get assignee() { return this.#record.data.assignee || null; }
  get estimate() { return this.#record.data.estimate ?? 0; }

  /** Everything above in one plain object, for code to return or log. */
  summary() {
    const { identifier, title, status, priority, estimate } = this.#record.data;
    return { identifier, title, status, priority, assignee: this.assignee, estimate: estimate ?? 0 };
  }

  /** Move to `backlog`, `todo`, `in_progress`, `in_review`, `done` or `canceled`. */
  async move(status) {
    if (!OPEN.includes(status) && !CLOSED.includes(status)) {
      throw new Error(`unknown status '${status}' (one of ${[...OPEN, ...CLOSED].join(", ")})`);
    }
    if (CLOSED.includes(status) && !isLead(this.#env.CALLER) && this.assignee !== nameOf(this.#env.CALLER)) {
      throw new Error(`${this.identifier} is assigned to ${this.assignee ?? "nobody"}: only they or a lead may close it`);
    }
    await this.#write({ status });
  }

  /** Assign to someone by name, or to nobody (`null`). */
  async assign(name) {
    await this.#write({ assignee: name ?? "" });
  }

  async comment(body) {
    await this.#env.DB.create(`${this.#record.path}/comments`, { author: authorOf(this.#env.CALLER), body });
  }

  /** The comments, oldest first, as plain `{ author, body, at }`. */
  async comments() {
    const records = await all(this.#env.DB, { collection: `${this.#record.path}/comments` });
    return records
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((r) => ({ author: r.data.author ?? "Anonymous", body: r.data.body, at: r.createdAt }));
  }

  // Only if nobody (a person in the page, another agent) changed the issue since it was read.
  async #write(patch) {
    this.#record = await this.#env.DB.update(this.#record.path, patch, { ifVersion: this.#record.version });
  }
}

class Cycle extends RpcTarget {
  #env;
  #record;

  constructor(env, record) {
    super();
    this.#env = env;
    this.#record = record;
  }

  get name() { return this.#record.data.name; }
  get startsAt() { return this.#record.data.startsAt; }
  get endsAt() { return this.#record.data.endsAt; }

  /** Its issues (only open ones with `{ open: true }`). */
  async issues({ open = false } = {}) {
    return (await this.#issueRecords(open)).map((r) => new Issue(this.#env, r));
  }

  /** Issues and estimate points: total, and done. */
  async progress() {
    const issues = (await all(this.#env.DB, { collection: "issues", where: { cycleId: this.#record.id } }))
      .map((r) => r.data)
      .filter((d) => d.status !== "canceled");
    const done = issues.filter((d) => d.status === "done");
    const points = (list) => list.reduce((sum, d) => sum + (d.estimate ?? 0), 0);
    return { issues: issues.length, done: done.length, points: points(issues), pointsDone: points(done) };
  }

  /** The team's cycle after this one, or `null`. */
  async next() {
    const next = await this.#nextRecord();
    return next ? new Cycle(this.#env, next) : null;
  }

  /** Move every open issue into the next cycle, all at once; returns their identifiers. */
  async carryOver() {
    const next = await this.#nextRecord();
    if (!next) throw new Error(`${this.name} is the team's last cycle: plan the next one first`);
    const open = await this.#issueRecords(true);
    if (open.length > 100) throw new Error(`${open.length} open issues: carry over at most 100 at once`);
    if (open.length > 0) {
      await this.#env.DB.batch(
        open.map((r) => ({ op: "update", path: r.path, data: { cycleId: next.id }, ifVersion: r.version })),
      );
    }
    return open.map((r) => r.data.identifier);
  }

  #issueRecords(open) {
    const where = { cycleId: this.#record.id, ...(open ? { status: { $in: OPEN } } : {}) };
    return all(this.#env.DB, { collection: "issues", where, orderBy: [{ field: "priority" }] });
  }

  async #nextRecord() {
    const later = await all(this.#env.DB, {
      collection: "cycles",
      where: { teamId: this.#record.data.teamId, startsAt: { $gt: this.#record.data.endsAt } },
      orderBy: [{ field: "startsAt" }],
    });
    return later[0] ?? null;
  }
}

class Team extends RpcTarget {
  #env;
  #record;

  constructor(env, record) {
    super();
    this.#env = env;
    this.#record = record;
  }

  get key() { return this.#record.data.key; }
  get name() { return this.#record.data.name; }

  /** The active cycle, or `null`. */
  async cycle() {
    const [active] = await all(this.#env.DB, { collection: "cycles", where: { teamId: this.#record.id, active: true } });
    return active ? new Cycle(this.#env, active) : null;
  }

  /** Its issues, optionally only those with one of `statuses`. */
  async issues(statuses) {
    const where = { teamId: this.#record.id, ...(statuses ? { status: { $in: statuses } } : {}) };
    const records = await all(this.#env.DB, { collection: "issues", where, orderBy: [{ field: "number" }] });
    return records.map((r) => new Issue(this.#env, r));
  }

  /** File a new issue (`ENG-110`, ...), assigned to whoever calls unless `fields.assignee` says otherwise. */
  async file(title, fields = {}) {
    // Mint the number atomically, as the page does.
    const team = await this.#env.DB.update(this.#record.path, { nextNumber: { $inc: 1 } });
    const number = team.data.nextNumber - 1;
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

export default class Tracker {
  /** A team by key (`"ENG"`). */
  async team(key) {
    const [record] = await all(this.env.DB, { collection: "teams", where: { key: String(key).toUpperCase() } });
    if (!record) throw new Error(`no team '${key}'`);
    return new Team(this.env, record);
  }

  /** An issue by identifier (`"ENG-104"`). */
  async issue(identifier) {
    const [record] = await all(this.env.DB, { collection: "issues", where: { identifier: String(identifier).toUpperCase() } });
    if (!record) throw new Error(`no issue '${identifier}'`);
    return new Issue(this.env, record);
  }

  /** Open issues assigned to whoever calls. */
  async mine() {
    const records = await all(this.env.DB, {
      collection: "issues",
      where: { assignee: nameOf(this.env.CALLER), status: { $in: OPEN } },
      orderBy: [{ field: "priority" }],
    });
    return records.map((r) => new Issue(this.env, r));
  }

  /** Full-text search over identifiers, titles and descriptions. */
  async search(text) {
    const { records } = await this.env.DB.query({ collection: "issues", search: { query: String(text) }, limit: 25 });
    return records.map((r) => new Issue(this.env, r));
  }
}
