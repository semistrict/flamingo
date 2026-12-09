// flamingo:bindings/POLLS: polls as objects, the only way to them. The rules lock `polls` and
// `ballots` shut (`allow read, write: if false`), so the page (`(await db.env()).POLLS`) and
// agents (`env.POLLS` in code_execute) go through this same code:
//
//   const poll = await env.POLLS.open("Lunch?", ["Tacos", "Ramen"]);
//   await poll.vote("Ramen");
//   await env.POLLS.poll(id).results();             // pipelined: one round trip
//
// Anyone `allow invoke` admits may open a poll and vote, once per person: voting again changes
// your vote (until the poll closes). Totals are public; ballots are never shown to anyone.
// Whoever opened a poll, or a database owner or developer, may close it.
//
// A binding is trusted server code: `this.env.DB` reads and writes with no Security Rules, so
// who may do what is decided here, from `this.env.CALLER`. Flamingo erases the types (it never
// checks them) and shows agents the declarations they make: annotate what agents call.
import { RpcTarget } from "cloudflare:workers";

/** A poll at a glance, as the caller sees it. */
interface PollSummary {
  id: string;
  question: string;
  choices: string[];
  /** Votes per choice, in the order of `choices`. */
  counts: number[];
  /** How many people voted. */
  ballots: number;
  open: boolean;
  /** When it stops taking votes by itself (ISO 8601), if ever. */
  closesAt: string | null;
  /** Who opened it. */
  openedBy: string;
  /** Your current vote, if you voted. */
  mine: string | null;
  /** Whether you may close it (you opened it, or you are an owner or developer). */
  canClose: boolean;
}

/** One choice's votes. */
interface ChoiceResult {
  choice: string;
  votes: number;
}

/** The totals of a poll: nobody sees individual ballots. */
interface PollResults {
  results: ChoiceResult[];
  ballots: number;
  open: boolean;
}

/** A `polls` document. */
interface PollData {
  question: string;
  choices: string[];
  counts: number[];
  ballots: number;
  openedBy: string;
  openedByName: string;
  closesAt: string | null;
  closedAt: string | null;
}

const MAX_CHOICES = 10;
/** How often a vote is retried when someone else voted on the same poll at the same moment. */
const MAX_ATTEMPTS = 5;

function isLead(caller: FlamingoCaller): boolean {
  return caller.roles.includes("owner") || caller.roles.includes("developer");
}

/** Who is voting: one ballot per signed-in principal (a person, or an agent with an identity of its own). */
function voterOf(caller: FlamingoCaller): string {
  if (!caller.uid) throw new Error("sign in to vote");
  return caller.uid;
}

function isOpen(data: PollData, now = new Date().toISOString()): boolean {
  return data.closedAt === null && (data.closesAt === null || data.closesAt > now);
}

function isConflict(err: unknown): boolean {
  return (err as Partial<FlamingoError> | null)?.code === "VERSION_CONFLICT";
}

class Poll extends RpcTarget {
  #env: BindingEnv;
  #id: string;

  constructor(env: BindingEnv, id: string) {
    super();
    this.#env = env;
    this.#id = id;
  }

  get id(): string {
    return this.#id;
  }

  /** Everything about the poll you may see, in one round trip. */
  async summary(): Promise<PollSummary> {
    const record = await this.#record();
    return summaryOf(record, await this.#myBallot(), this.#env.CALLER);
  }

  /** The totals so far. */
  async results(): Promise<PollResults> {
    return resultsOf(this.#data(await this.#record()));
  }

  /**
   * Vote for `choice` (one of the poll's choices), or change your vote. Your ballot and the
   * totals are written together, so the totals always match the ballots.
   */
  async vote(choice: string): Promise<PollResults> {
    const voter = voterOf(this.#env.CALLER);
    for (let attempt = 1; ; attempt++) {
      const record = await this.#record();
      const data = this.#data(record);
      if (!isOpen(data)) throw new Error("this poll is closed");
      const index = data.choices.indexOf(choice);
      if (index < 0) throw new Error(`'${choice}' is not a choice (one of ${data.choices.map((c) => `'${c}'`).join(", ")})`);
      const ballot = await this.#myBallot();
      const previous = ballot ? data.choices.indexOf(String(ballot.data.choice)) : -1;
      if (previous === index) return resultsOf(data);
      const counts = [...data.counts];
      counts[index] = (counts[index] ?? 0) + 1;
      if (previous >= 0) counts[previous] = (counts[previous] ?? 0) - 1;
      const operations: FlamingoBatchOperation[] = [
        ballot
          ? { op: "update", path: ballot.path, data: { choice }, ifVersion: ballot.version }
          : { op: "create", collection: "ballots", id: ballotId(this.#id, voter), data: { poll: this.#id, voter, choice } },
        // The poll's version guards the totals: two votes at once never count from the same state.
        { op: "update", path: record.path, data: { counts, ballots: data.ballots + (ballot ? 0 : 1) }, ifVersion: record.version },
      ];
      try {
        await this.#env.DB.batch(operations);
        return resultsOf({ ...data, counts, ballots: data.ballots + (ballot ? 0 : 1) });
      } catch (err) {
        if (!isConflict(err) || attempt >= MAX_ATTEMPTS) throw err;
      }
    }
  }

  /** Stop taking votes. For whoever opened it, or an owner or developer. */
  async close(): Promise<PollSummary> {
    const record = await this.#record();
    const data = this.#data(record);
    if (!canClose(data, this.#env.CALLER)) throw new Error("only whoever opened this poll, or a database owner or developer, may close it");
    const closed = data.closedAt ? record : await this.#env.DB.update(record.path, { closedAt: new Date().toISOString() });
    return summaryOf(closed, await this.#myBallot(), this.#env.CALLER);
  }

  async #record(): Promise<FlamingoRecord> {
    const record = await this.#env.DB.get(`polls/${this.#id}`);
    if (!record) throw new Error(`no poll '${this.#id}'`);
    return record;
  }

  #data(record: FlamingoRecord): PollData {
    return record.data as unknown as PollData;
  }

  async #myBallot(): Promise<FlamingoRecord | null> {
    const uid = this.#env.CALLER.uid;
    return uid ? this.#env.DB.get(`ballots/${ballotId(this.#id, uid)}`) : null;
  }
}

function ballotId(poll: string, voter: string): string {
  return `${poll}.${voter}`;
}

function canClose(data: PollData, caller: FlamingoCaller): boolean {
  return isLead(caller) || (caller.uid !== null && caller.uid === data.openedBy);
}

function resultsOf(data: PollData): PollResults {
  return {
    results: data.choices.map((choice, i) => ({ choice, votes: data.counts[i] ?? 0 })),
    ballots: data.ballots,
    open: isOpen(data),
  };
}

function summaryOf(record: FlamingoRecord, ballot: FlamingoRecord | null, caller: FlamingoCaller): PollSummary {
  const data = record.data as unknown as PollData;
  return {
    id: record.id,
    question: data.question,
    choices: data.choices,
    counts: data.counts,
    ballots: data.ballots,
    open: isOpen(data),
    closesAt: data.closesAt,
    openedBy: data.openedByName,
    mine: ballot ? String(ballot.data.choice) : null,
    canClose: canClose(data, caller),
  };
}

/** Following polls (`Polls.watch`): stop with `close()`, or just go away. */
class Following extends RpcTarget {
  #watches: FlamingoWatch[];

  constructor(watches: FlamingoWatch[]) {
    super();
    this.#watches = watches;
  }

  /** Stop following. */
  close(): void {
    for (const watch of this.#watches) watch.close();
  }
}

/** Polls: open one, vote once each (changing your vote is fine), see the totals. Nobody reads the ballots. */
export default class Polls {
  declare private env: BindingEnv;

  /**
   * Open a poll: a question and 2 to 10 distinct choices, optionally closing by itself at
   * `closesAt` (ISO 8601). Anyone may open one.
   */
  async open(question: string, choices: string[], closesAt?: string): Promise<Poll> {
    const opener = voterOf(this.env.CALLER);
    const text = String(question ?? "").trim();
    if (!text || text.length > 200) throw new Error("a question has 1 to 200 characters");
    const options = (choices ?? []).map((c) => String(c).trim()).filter(Boolean);
    if (options.length < 2 || options.length > MAX_CHOICES) throw new Error(`a poll has 2 to ${MAX_CHOICES} choices`);
    if (new Set(options).size !== options.length) throw new Error("choices must differ");
    if (closesAt !== undefined && Number.isNaN(Date.parse(closesAt))) throw new Error("closesAt is an ISO 8601 date and time");
    const data: PollData = {
      question: text,
      choices: options,
      counts: options.map(() => 0),
      ballots: 0,
      openedBy: opener,
      openedByName: this.env.CALLER.name ?? opener,
      closesAt: closesAt ? new Date(closesAt).toISOString() : null,
      closedAt: null,
    };
    const record = await this.env.DB.create("polls", data as unknown as Record<string, unknown>);
    return new Poll(this.env, record.id);
  }

  /** A poll by its id. */
  async poll(id: string): Promise<Poll> {
    const record = await this.env.DB.get(`polls/${id}`);
    if (!record) throw new Error(`no poll '${id}'`);
    return new Poll(this.env, record.id);
  }

  /**
   * Follow every poll as you see it: `onPolls` gets the list now (as `list()` gives it), and again
   * whenever a poll opens, closes or gets a vote, or your own vote changes (on any device), until
   * you `close()` what this returns or go away. Nothing to poll.
   */
  async watch(onPolls: (polls: PollSummary[]) => void | Promise<void>): Promise<Following> {
    // Changes come in bursts (a vote writes a ballot and its poll): one fresh list for each burst.
    let delivering: Promise<void> = Promise.resolve();
    let queued = false;
    const push = (): Promise<void> => {
      if (queued) return delivering;
      queued = true;
      delivering = delivering
        .then(async () => {
          queued = false;
          await onPolls(await this.list());
        })
        .catch((err) => console.warn("could not push polls:", err));
      return delivering;
    };
    const watches = [await this.env.DB.watch({ collection: "polls", limit: 100 }, push)];
    const uid = this.env.CALLER.uid;
    if (uid) watches.push(await this.env.DB.watch({ collection: "ballots", where: { voter: uid }, limit: 100 }, push));
    return new Following(watches);
  }

  /** Every poll, newest first (open ones first), as you see it. */
  async list(): Promise<PollSummary[]> {
    const polls: FlamingoRecord[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.env.DB.query({ collection: "polls", limit: 100, cursor });
      polls.push(...page.records);
      cursor = page.nextCursor;
    } while (cursor);
    const uid = this.env.CALLER.uid;
    const mine = new Map<string, FlamingoRecord>();
    if (uid) {
      const { records } = await this.env.DB.query({ collection: "ballots", where: { voter: uid }, limit: 100 });
      for (const ballot of records) mine.set(String(ballot.data.poll), ballot);
    }
    polls.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const summaries = polls.map((record) => summaryOf(record, mine.get(record.id) ?? null, this.env.CALLER));
    return [...summaries.filter((p) => p.open), ...summaries.filter((p) => !p.open)];
  }
}
