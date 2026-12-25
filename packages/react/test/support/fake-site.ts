import { FlamingoError, type FlamingoClient, type FlamingoSite, type LiveQueryState, type Person, type PresenceRoomState, type SiteApiStatus } from "@flamingo/client";

type Listener<T> = (state: T) => void;

const EMPTY: LiveQueryState = {
  status: "connecting",
  records: [],
  byId: new Map(),
  byPath: new Map(),
  seq: 0,
  truncated: false,
  fromCache: false,
  hasPending: false,
  error: null,
};

/** A live query the test answers for the server. */
export class FakeQuery {
  readonly listeners = new Set<Listener<LiveQueryState>>();
  state = EMPTY;
  handles = 0;
  resyncs = 0;
  readonly path: string;
  readonly options: unknown;

  constructor(path: string, options: unknown) {
    this.path = path;
    this.options = options;
  }

  answer(...ids: string[]): void {
    const records = ids.map((id) => ({ id, path: `${this.path}/${id}`, data: { title: id } }) as unknown as LiveQueryState["records"][number]);
    this.set({
      status: "live",
      seq: this.state.seq + 1,
      records,
      byId: new Map(records.map((record) => [record.id, record])),
      byPath: new Map(records.map((record) => [record.path, record])),
    });
  }

  fail(message: string): void {
    this.set({ status: "error", error: new FlamingoError("RULE_DENIED", message) });
  }

  set(change: Partial<LiveQueryState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of [...this.listeners]) listener(this.state);
  }
}

/** Shares queries that are the same while one is open, as the client does. */
class FakeQueries {
  /** Every subscription ever made, in order. */
  readonly opened: FakeQuery[] = [];
  /** For a site that answers by itself. */
  onOpen: (query: FakeQuery) => void = () => {};
  readonly #open = new Map<string, FakeQuery>();

  live(path: string, options: unknown = {}) {
    if ((options as { limit?: number }).limit === -1) throw new FlamingoError("INVALID_QUERY", "The limit must be positive.");
    const key = JSON.stringify([path, options]);
    let query = this.#open.get(key);
    if (!query) {
      query = new FakeQuery(path, options);
      this.#open.set(key, query);
      this.opened.push(query);
      this.onOpen(query);
    }
    const shared = query;
    shared.handles++;
    return {
      getSnapshot: () => shared.state,
      subscribe(listener: Listener<LiveQueryState>) {
        shared.listeners.add(listener);
        return () => void shared.listeners.delete(listener);
      },
      resync: () => void shared.resyncs++,
      close: () => {
        if (--shared.handles === 0) this.#open.delete(key);
      },
    };
  }

  get open(): string[] {
    return [...this.#open.values()].map((query) => query.path);
  }
}

export class FakeRoom {
  state: PresenceRoomState = { status: "connecting", selfPeerId: null, self: null, others: [], peers: [], error: null };
  readonly listeners = new Set<Listener<PresenceRoomState>>();
  readonly events = new Set<[string, () => void]>();
  readonly sent: unknown[] = [];
  closed = false;
  readonly name: string;
  readonly options: unknown;

  constructor(name: string, options: unknown) {
    this.name = name;
    this.options = options;
  }

  subscribe(listener: Listener<PresenceRoomState>, options?: { immediate?: boolean }) {
    this.listeners.add(listener);
    if (options?.immediate) listener(this.state);
    return () => void this.listeners.delete(listener);
  }
  onEvent(event: string, listener: () => void) {
    this.events.add([event, listener]);
    return () => this.events.forEach((entry) => entry[1] === listener && this.events.delete(entry));
  }
  /** Another peer sends an event. */
  emit(name: string) {
    if (!this.closed) this.events.forEach(([event, listener]) => event === name && listener());
  }
  update(patch: unknown) {
    this.sent.push(patch);
  }
  close() {
    this.closed = true;
  }
  set(change: Partial<PresenceRoomState>) {
    this.state = { ...this.state, ...change };
    for (const listener of [...this.listeners]) listener(this.state);
  }
}

/** An `env` whose connection the test can break. */
export class FakeEnv {
  readonly CALLER: { uid: string };
  broken = false;
  closed = false;
  readonly DB = { env: async () => this.call() };

  constructor(uid = "usr_1") {
    this.CALLER = { uid };
  }

  /** What every call through it does. */
  call = () => {
    if (this.broken) throw new Error("Peer closed WebSocket: 1006");
  };

  close(): void {
    this.closed = true;
  }
}

export function fakeSite() {
  const queries = new FakeQueries();
  const rooms: FakeRoom[] = [];
  const navigations: { to: string; options: unknown }[] = [];
  const onNavigate = new Set<(location: unknown) => void>();
  const locationOf = (to: string) => {
    const url = new URL(to, "https://site.test/");
    return { path: url.pathname, search: url.search, hash: url.hash, params: url.searchParams, href: url.pathname + url.search + url.hash, state: null };
  };
  let location = locationOf("/");
  let env: () => Promise<unknown> = async () => new FakeEnv();
  let people: () => Promise<Person[]> = async () => [];
  let api: Partial<SiteApiStatus> | null = null;
  /** What was asked of the outside API. */
  const asked: unknown[] = [];
  const site = {
    apis: {
      open: (id: string) => ({
        status: async () => (api?.id === id ? api : null),
        requestAccess: async (options: unknown) => {
          asked.push(options);
          if (api) api = { ...api, grantState: "ready" };
          return api;
        },
        disconnect: async () => {
          if (api) api = { ...api, grantState: "needs_connect" };
        },
        fetch: async (input: string) => new Response(input),
      }),
    },
    viewer: { uid: "usr_1", name: "Ada", principalType: "user" },
    get location() {
      return { ...location };
    },
    navigate(to: string, options?: unknown) {
      navigations.push({ to, options });
      location = locationOf(to);
      for (const listener of onNavigate) listener({ ...location });
    },
    onNavigate(listener: (location: unknown) => void) {
      onNavigate.add(listener);
      return () => onNavigate.delete(listener);
    },
  };
  const db = {
    collection: (path: string) => ({ live: (options: unknown) => queries.live(path, options) }),
    collectionGroup: (name: string) => ({ live: (options: unknown) => queries.live(`group:${name}`, options) }),
    liveTree: (prefix: string, options: unknown) => queries.live(`tree:${prefix}`, options),
    env: () => env(),
    people: () => people(),
    presence(name: string, options: unknown) {
      const room = new FakeRoom(name, options);
      rooms.push(room);
      fake.onRoom(room);
      return room;
    },
  };
  const fake = {
    client: { db: db as unknown as FlamingoClient, site: site as unknown as FlamingoSite },
    queries,
    rooms,
    /** For a site where others are. */
    onRoom: (_room: FakeRoom): void => {},
    navigations,
    asked,
    setApi(next: Partial<SiteApiStatus>) {
      api = next;
    },
    setEnv(next: () => Promise<unknown>) {
      env = next;
    },
    setPeople(next: () => Promise<Person[]>) {
      people = next;
    },
  };
  return fake;
}

export type FakeSite = ReturnType<typeof fakeSite>;
