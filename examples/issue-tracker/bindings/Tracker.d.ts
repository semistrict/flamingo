/**
 * env.Tracker: the issue tracker as objects. Methods return live objects (Team, Cycle, Issue):
 * call their methods directly, and chain calls without awaiting in between to pipeline them
 * (`await env.Tracker.team("ENG").cycle()` is one round trip). Each getter read is a round trip
 * too: use `issue.summary()` to read everything at once.
 */
interface Tracker {
  /** A team by key ("ENG", "DES"). Throws if there is none. */
  team(key: string): Promise<Team>;
  /** An issue by identifier ("ENG-104"). Throws if there is none. */
  issue(identifier: string): Promise<Issue>;
  /** Open issues assigned to you. */
  mine(): Promise<Issue[]>;
  /** Full-text search over identifiers, titles and descriptions (at most 25). */
  search(text: string): Promise<Issue[]>;
}

type Status = "backlog" | "todo" | "in_progress" | "in_review" | "done" | "canceled";

interface Team {
  readonly key: Promise<string>;
  readonly name: Promise<string>;
  /** The active cycle, or null. */
  cycle(): Promise<Cycle | null>;
  /** Its issues, by number; only those with one of `statuses` if given. */
  issues(statuses?: Status[]): Promise<Issue[]>;
  /** File a new issue ("ENG-110"), assigned to you unless `fields.assignee` says otherwise. */
  file(
    title: string,
    fields?: { description?: string; status?: Status; priority?: 1 | 2 | 3 | 4; assignee?: string; estimate?: number; labels?: string[]; projectId?: string; cycleId?: string },
  ): Promise<Issue>;
}

interface Cycle {
  readonly name: Promise<string>;
  readonly startsAt: Promise<string>;
  readonly endsAt: Promise<string>;
  /** Its issues, most urgent first; only open ones with `{ open: true }`. */
  issues(options?: { open?: boolean }): Promise<Issue[]>;
  /** Issue counts and estimate points (canceled issues left out). */
  progress(): Promise<{ issues: number; done: number; points: number; pointsDone: number }>;
  /** The team's next cycle, or null. */
  next(): Promise<Cycle | null>;
  /** Move every open issue into the next cycle at once; returns their identifiers. */
  carryOver(): Promise<string[]>;
}

interface Issue {
  readonly identifier: Promise<string>;
  readonly title: Promise<string>;
  readonly status: Promise<Status>;
  /** 1 (urgent) to 4 (low). */
  readonly priority: Promise<number>;
  readonly assignee: Promise<string | null>;
  readonly estimate: Promise<number>;
  summary(): Promise<{ identifier: string; title: string; status: Status; priority: number; assignee: string | null; estimate: number }>;
  /** Closing (done, canceled) is for the assignee or a lead (owner, developer). */
  move(status: Status): Promise<void>;
  /** Assign by name, or unassign with null. */
  assign(name: string | null): Promise<void>;
  comment(body: string): Promise<void>;
  /** Oldest first. */
  comments(): Promise<Array<{ author: string; body: string; at: string }>>;
}
