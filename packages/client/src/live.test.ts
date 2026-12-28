import { afterEach, describe, expect, it, vi } from "vitest";
import { newHttpBatchRpcResponse, RpcTarget } from "capnweb";
import { FlamingoError, type BatchOperation, type RecordEnvelope } from "@flamingo/protocol";
import { createClient, createLiveQuery, earliestAssetExpiryMs, HttpTransport, InMemoryCacheStorage, op } from "./index.ts";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readonly OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<(evt: { data?: string }) => void>>();

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (evt: { data?: string }) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  drop() {
    this.readyState = 3;
    this.emit("close");
  }

  deliver(frame: unknown) {
    this.emit("message", { data: JSON.stringify(frame) });
  }

  emit(type: string, evt: { data?: string } = {}) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(evt);
    }
  }
}

function rec(
  collection: string,
  id: string,
  data: Record<string, unknown>,
  extra: Partial<RecordEnvelope> = {},
): RecordEnvelope {
  return {
    id,
    path: `${collection}/${id}`,
    collection,
    version: 1,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
    ownerId: "usr_1",
    sessionId: null,
    createdBy: null,
    updatedBy: null,
    data,
    ...extra,
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe("LiveQuery & SharedRealtimeSocket", () => {
  afterEach(() => {
    MockWebSocket.instances = [];
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const config = {
    url: "https://api.flamingo.dev", orgId: "org_1", siteId: "site_1",
    WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
  };

  it.each([0, -1, 1.5, 1001, NaN, Infinity, null, "5", {}, [1]])("rejects limit %j before cache or socket access", (bad) => {
    const cache = new InMemoryCacheStorage();
    const get = vi.spyOn(cache, "get");
    const db = createClient({ ...config, cache });
    const transport = new HttpTransport(config);
    const options = { limit: bad as number };
    const expected = expect.objectContaining({ code: "INVALID_QUERY", hint: expect.stringContaining("1000") });
    for (const open of [
      () => db.collection("tasks").live(options),
      () => db.collectionGroup("tasks").live(options),
      () => db.liveTree("*", options),
      () => db.collection("tasks").subscribe(options, {}),
      () => db.collectionGroup("tasks").subscribe(options, {}),
      () => db.subscribeTree("*", options, {}),
      () => createLiveQuery({ transport, cache, collection: "tasks", collectionGroup: false, recursive: false, options }),
      () => transport.subscribe({ op: "subscribe", subId: "s", collection: "tasks", collectionGroup: false, recursive: false, includeInitial: true, ...options }, () => {}),
    ]) expect(open).toThrow(expected);
    expect(get).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it("validates one-shot queries before requesting credentials", async () => {
    const getToken = vi.fn(() => "token");
    const db = createClient({ ...config, getToken });
    for (const input of [{ limit: 0 }, { limit: 101 }, { limit: null as unknown as number }, { where: { x: { $bad: true } } }]) {
      const error = { code: "INVALID_QUERY" };
      await expect(db.collection("tasks").query(input)).rejects.toMatchObject(error);
      await expect(db.collectionGroup("tasks").query(input)).rejects.toMatchObject(error);
      await expect(db.queryTree("*", input)).rejects.toMatchObject(error);
    }
    expect(getToken).not.toHaveBeenCalled();
  });

  it("refuses options it would otherwise drop on the way to the server", async () => {
    const tasks = createClient(config).collection("tasks");
    // As plain JavaScript, a hosted page's, may call them.
    const filter = { filter: { done: true } } as object;
    await expect(tasks.query(filter)).rejects.toMatchObject({
      code: "INVALID_QUERY",
      message: "Invalid arguments to query(): Unknown field 'filter' (it takes where, search, vector, orderBy, limit, cursor, select, explain).",
    });
    expect(() => tasks.live(filter)).toThrow("Invalid arguments to live(): Unknown field 'filter'");
    expect(() => tasks.subscribe(filter, {})).toThrow("Invalid arguments to subscribe(): Unknown field 'filter'");
  });

  it("uses the live default and accepts the maximum limit", async () => {
    const db = createClient(config);
    const live = db.collection("tasks").live();
    const large = db.collection("tasks").live({ limit: 1000 });
    const close = db.subscribeTree("*", { limit: 1000 }, {});
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    expect(ws.sent.map((frame) => JSON.parse(frame).limit)).toEqual([50, 1000, 1000]);
    large.close();
    live.close();
    close();
  });

  it("rejects nested filter errors before hydrating a subscription", () => {
    const db = createClient(config);
    for (const condition of [{ $in: Array(31).fill(1) }, { $unsupported: true }]) {
      const where = { $or: [{}, { $and: [{ x: condition }] }] };
      expect(() => db.collection("tasks").live({ where })).toThrow(FlamingoError);
      expect(() => db.subscribeTree("*", { where }, {})).toThrow(FlamingoError);
    }
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  const expired = { op: "error", code: "TOKEN_EXPIRED", message: "Token expired" };
  const authenticated = (ttl: number | null) => ({
    op: "auth_ok", principalId: "usr_1", expiresAt: ttl === null ? null : Date.now() + ttl,
  });

  it("refreshes one minute early, handles short lifetimes and cancels the timer on last close", async () => {
    vi.useFakeTimers();
    let rotation = 0;
    const getToken = vi.fn(() => `token_${++rotation}`);
    const db = createClient({ ...config, getToken, sessionId: "ses_1" });
    const a = db.collection("issues").live();
    const b = db.collection("projects").live();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    ws.deliver(authenticated(180_000));
    await vi.advanceTimersByTimeAsync(119_999);
    expect(getToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse(ws.sent[3]!)).toEqual({ op: "auth", token: "token_2", sessionId: "ses_1" });
    ws.deliver(authenticated(10_000));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(getToken).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse(ws.sent[4]!)).toEqual({ op: "auth", token: "token_3", sessionId: "ses_1" });
    ws.deliver(authenticated(180_000));
    a.close();
    expect(vi.getTimerCount()).toBe(1);
    b.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(getToken).toHaveBeenCalledTimes(3);
  });

  it("goes by how long a token lasts, whatever this computer's clock says", async () => {
    vi.useFakeTimers();
    let rotation = 0;
    const getToken = vi.fn(() => `token_${++rotation}`);
    const live = createClient({ ...config, getToken }).collection("issues").live();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    // The server is an hour behind: by this clock its tokens ended long ago.
    const frame = () => ({ op: "auth_ok", principalId: "usr_1", expiresAt: Date.now() - 3_600_000 + 180_000, ttlMs: 180_000 });
    ws.deliver(frame());
    await vi.advanceTimersByTimeAsync(119_999);
    expect(getToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(getToken).toHaveBeenCalledTimes(2);
    ws.deliver(frame());
    expect(live.getSnapshot().error).toBeNull();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(getToken).toHaveBeenCalledTimes(2);
    live.close();
  });

  it("coalesces expiry signals and resumes each active subscription only after authentication", async () => {
    vi.useFakeTimers();
    let release!: (token: string) => void;
    const rotating = new Promise<string>((resolve) => { release = resolve; });
    const getToken = vi.fn<() => string | Promise<string>>(() => rotating).mockReturnValueOnce("initial");
    const db = createClient({ ...config, getToken });
    const a = db.collection("issues").live();
    const b = db.collectionGroup("projects").live();
    const old = db.liveTree("archive");
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    const [aId, bId] = ws.sent.slice(1).map((s) => JSON.parse(s).subId);
    ws.deliver(authenticated(120_000));
    ws.deliver({ op: "snapshot", subId: aId, seq: 0, records: [] });
    ws.deliver({ op: "event", subId: aId, seq: 7, event: "create", record: rec("issues", "a", {}) });
    ws.deliver({ op: "snapshot", subId: bId, seq: 0, records: [] });
    ws.deliver(expired);
    ws.deliver({ ...expired, subId: aId });
    old.close();
    const late = db.collection("notes").live();
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(a.getSnapshot().error).toBeNull();
    release("fresh");
    await flushMicrotasks();
    ws.deliver({ ...expired, subId: bId });
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({ op: "auth", token: "fresh" });
    const before = ws.sent.length;
    ws.deliver(authenticated(null));
    expect(ws.sent.slice(before).map((s) => JSON.parse(s))).toMatchObject([
      { op: "subscribe", subId: aId, includeInitial: false, afterSeq: 7 },
      { op: "subscribe", subId: bId, includeInitial: false, afterSeq: 0 },
      { op: "subscribe", collection: "notes", includeInitial: true },
    ]);
    // A delivery from the prior registration must not jump past the replay cursor.
    ws.deliver({ op: "event", subId: aId, seq: 9, event: "create", record: rec("issues", "b", {}) });
    expect(a.getSnapshot().seq).toBe(7);
    ws.deliver({ op: "subscribed", subId: aId, queryHash: "h" });
    ws.deliver({ op: "event", subId: aId, seq: 8, event: "update", record: rec("issues", "a", { edited: true }) });
    ws.deliver({ op: "event", subId: aId, seq: 9, event: "create", record: rec("issues", "b", {}) });
    ws.deliver({ op: "synced", subId: aId, seq: 9 });
    expect(a.getSnapshot().records.map((r) => r.id)).toEqual(["a", "b"]);
    expect(a.getSnapshot().byId.get("a")?.data.edited).toBe(true);
    expect(a.getSnapshot()).toMatchObject({ status: "live", seq: 9, error: null });
    expect(b.getSnapshot().error).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(getToken).toHaveBeenCalledTimes(2);
    a.close();
    b.close();
    late.close();
  });

  it.each([0, 42])("recovers the first event after expiry from registration seq %i", async (seq) => {
    const db = createClient({ ...config, getToken: () => "token" });
    const onCreate = vi.fn();
    const close = db.collection("items").subscribe({ includeInitial: false }, { onCreate });
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    const { subId } = JSON.parse(ws.sent[1]!);
    ws.deliver(authenticated(null));
    ws.deliver({ op: "subscribed", subId, queryHash: "h", seq });
    // Another expiry before replay finishes must not jump to the replacement watermark.
    for (let i = 0; i < 2; i++) {
      ws.deliver({ ...expired, subId });
      await flushMicrotasks();
      ws.deliver(authenticated(null));
      expect(JSON.parse(ws.sent.at(-1)!)).toMatchObject({ op: "subscribe", subId, afterSeq: seq });
      ws.deliver({ op: "subscribed", subId, queryHash: "h", seq: seq + 1 });
    }
    const record = rec("items", "first", {});
    ws.deliver({ op: "event", subId, seq: seq + 1, event: "create", record });
    expect(onCreate).toHaveBeenCalledExactlyOnceWith(record, seq + 1);
    close();
  });

  it("keeps pending snapshots and explicit replay cursors across an early refresh", async () => {
    const db = createClient({ ...config, getToken: () => "token" });
    const snapshot = db.collection("items").subscribe({ includeInitial: true }, {});
    const replay = db.collection("items").subscribe({ includeInitial: false, afterSeq: 3 }, {});
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    ws.deliver(authenticated(null));
    const registrations = ws.sent.slice(1).map((frame) => JSON.parse(frame));
    for (const { subId } of registrations) ws.deliver({ op: "subscribed", subId, queryHash: "h", seq: 10 });
    ws.deliver(expired);
    await flushMicrotasks();
    ws.deliver(authenticated(null));
    expect(ws.sent.slice(-2).map((frame) => JSON.parse(frame))).toEqual(registrations);
    snapshot();
    replay();
  });

  it("reports a gap when an older server omitted the events-only registration cursor", async () => {
    const db = createClient({ ...config, getToken: () => "token" });
    const onOverflow = vi.fn();
    const close = db.collection("items").subscribe({ includeInitial: false }, { onOverflow });
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    const { subId } = JSON.parse(ws.sent[1]!);
    ws.deliver(authenticated(null));
    ws.deliver({ op: "subscribed", subId, queryHash: "h" });
    ws.deliver(expired);
    await flushMicrotasks();
    ws.deliver(authenticated(null));
    expect(onOverflow).toHaveBeenCalledWith(expect.objectContaining({ reason: "cursor_unavailable", resyncRequired: true }));
    close();
  });

  it("joins a proactive refresh when delivery pauses before auth_ok", async () => {
    vi.useFakeTimers();
    const getToken = vi.fn(() => "fresh").mockReturnValueOnce("initial");
    const live = createClient({ ...config, getToken }).collection("tasks").live();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    const { subId } = JSON.parse(ws.sent[1]!);
    ws.deliver(authenticated(4_000));
    ws.deliver({ op: "snapshot", subId, seq: 12, records: [] });
    await vi.advanceTimersByTimeAsync(4_000);
    ws.deliver(expired);
    ws.deliver(authenticated(120_000));
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(JSON.parse(ws.sent.at(-1)!)).toMatchObject({ op: "subscribe", subId, afterSeq: 12 });
    expect(live.getSnapshot().error).toBeNull();
    live.close();
  });

  it("bounds the wait for an unacknowledged refresh", async () => {
    vi.useFakeTimers();
    const getToken = vi.fn(() => "fresh").mockReturnValueOnce("initial");
    const live = createClient({ ...config, getToken }).collection("tasks").live();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    ws.deliver(expired);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(live.getSnapshot().error?.code).toBe("TOKEN_EXPIRED");
    expect(ws.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    live.close();
  });

  it("ignores stale refresh results and cancels expiry on disconnect", async () => {
    vi.useFakeTimers();
    let release!: (token: string) => void;
    const rotating = new Promise<string>((resolve) => { release = resolve; });
    const getToken = vi.fn<() => string | Promise<string>>(() => "reconnected")
      .mockReturnValueOnce("initial").mockReturnValueOnce(rotating);
    const db = createClient({ ...config, getToken });
    const live = db.collection("tasks").live();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    ws.deliver(authenticated(2_000));
    await vi.advanceTimersByTimeAsync(1_000);
    ws.drop();
    await vi.advanceTimersByTimeAsync(250);
    const second = MockWebSocket.instances[1]!;
    second.open();
    await flushMicrotasks();
    second.deliver(authenticated(2_000));
    release("stale");
    await flushMicrotasks();
    expect(ws.sent).toHaveLength(2);
    expect(second.sent).toHaveLength(2);
    second.drop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getToken).toHaveBeenCalledTimes(3);
    live.close();
  });

  it("goes on, missing nothing, once a getter that can't answer for now can again", async () => {
    vi.useFakeTimers();
    const unavailable = new FlamingoError("UPSTREAM_UNAVAILABLE", "Not now");
    const getToken = vi.fn<() => Promise<string>>(async () => "next")
      .mockResolvedValueOnce("initial").mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    const live = createClient({ ...config, getToken }).collection("tasks").live();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    const { subId } = JSON.parse(ws.sent[1]!) as { subId: string };
    ws.deliver(authenticated(2_000));
    ws.deliver({ op: "snapshot", subId, seq: 7, records: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ws.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    MockWebSocket.instances[1]!.open();
    await flushMicrotasks();
    expect(MockWebSocket.instances[1]!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    const third = MockWebSocket.instances[2]!;
    third.open();
    await flushMicrotasks();
    expect(third.sent.map((frame) => JSON.parse(frame))).toMatchObject([
      { op: "auth", token: "next" },
      { op: "subscribe", afterSeq: 7, includeInitial: false },
    ]);
    expect(live.getSnapshot().error).toBeFalsy();
    live.close();
  });

  it.each(["missing", "rejected", "server", "account"])("surfaces failed refresh once per subscriber (%s)", async (kind) => {
    vi.useFakeTimers();
    const getToken = vi.fn<() => Promise<string | null>>(async () => {
      if (kind === "rejected") throw new Error("Private getter failure");
      return kind === "missing" ? null : "next";
    }).mockResolvedValueOnce("initial");
    const db = createClient({ ...config, getToken });
    const onError = vi.fn();
    const close = db.collection("tasks").subscribe({}, { onError });
    const live = db.collection("issues").live();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    ws.deliver(authenticated(120_000));
    ws.deliver(expired);
    expect(onError).not.toHaveBeenCalled();
    await flushMicrotasks();
    if (kind === "server") ws.deliver(expired);
    if (kind === "account") ws.deliver({ ...authenticated(120_000), principalId: "usr_2" });
    const code = kind === "account" ? "UNAUTHENTICATED" : "TOKEN_EXPIRED";
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code }));
    expect(live.getSnapshot()).toMatchObject({ status: "error", error: { code } });
    expect(vi.getTimerCount()).toBe(0);
    expect(ws.closed).toBe(true);
    close();
    live.close();
  });

  it("materializes snapshot + 5-event transitions in orderBy order and exposes getSnapshot/subscribe", async () => {
    const db = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      getToken: () => "tok_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
    });

    const live = db.collection("issues").live({
      orderBy: [{ field: "priority", dir: "asc" }],
      limit: 50,
    });

    expect(live.getSnapshot().status).toBe("connecting");
    const seen: string[] = [];
    // Default subscribe does not fire synchronously (compatible with useSyncExternalStore)
    const unsub = live.subscribe((s) => seen.push(`${s.status}:${s.records.map((r) => r.id).join(",")}`));
    expect(seen).toEqual([]);

    const immediateSeen: string[] = [];
    live.subscribe((s) => immediateSeen.push(s.status), { immediate: true });
    expect(immediateSeen).toEqual(["connecting"]);

    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();

    const subFrame = JSON.parse(ws.sent[1]!) as { subId: string };
    ws.deliver({
      op: "snapshot",
      subId: subFrame.subId,
      seq: 10,
      records: [
        rec("issues", "i_2", { title: "Medium", priority: 2 }),
        rec("issues", "i_1", { title: "Urgent", priority: 1 }),
      ],
    });

    expect(live.getSnapshot().status).toBe("live");
    expect(live.getSnapshot().records.map((r) => r.id)).toEqual(["i_1", "i_2"]);
    expect(live.getSnapshot().byId.get("i_1")?.data.title).toBe("Urgent");

    // create -> inserts sorted
    ws.deliver({
      op: "event",
      subId: subFrame.subId,
      seq: 11,
      event: "create",
      record: rec("issues", "i_0", { title: "Blocker", priority: 0 }),
    });
    expect(live.getSnapshot().records.map((r) => r.id)).toEqual(["i_0", "i_1", "i_2"]);

    // update -> re-sorts when priority changes
    ws.deliver({
      op: "event",
      subId: subFrame.subId,
      seq: 12,
      event: "update",
      record: rec("issues", "i_2", { title: "Now top", priority: -1 }, { version: 2 }),
      previous: rec("issues", "i_2", { title: "Medium", priority: 2 }),
    });
    expect(live.getSnapshot().records.map((r) => r.id)).toEqual(["i_2", "i_0", "i_1"]);

    // enter + leave + delete
    ws.deliver({
      op: "event",
      subId: subFrame.subId,
      seq: 13,
      event: "enter",
      record: rec("issues", "i_3", { title: "Entered", priority: 3 }),
    });
    ws.deliver({
      op: "event",
      subId: subFrame.subId,
      seq: 14,
      event: "leave",
      record: rec("issues", "i_1", { title: "Urgent", priority: 1 }),
    });
    ws.deliver({
      op: "event",
      subId: subFrame.subId,
      seq: 15,
      event: "delete",
      record: rec("issues", "i_0", { title: "Blocker", priority: 0 }),
    });

    expect(live.getSnapshot().records.map((r) => r.id)).toEqual(["i_2", "i_3"]);
    expect(live.getSnapshot().seq).toBe(15);
    expect(seen).toEqual(["live:i_1,i_2", "live:i_0,i_1,i_2", "live:i_2,i_0,i_1", "live:i_2,i_0,i_1,i_3", "live:i_2,i_0,i_3", "live:i_2,i_3"]);

    unsub();
    live.close();
    expect(live.getSnapshot().status).toBe("closed");
    expect(ws.closed).toBe(true);
  });

  it("keeps group snapshots and live updates in cursor order across mixed types and tied ranks", async () => {
    const live = createClient(config).collectionGroup("docs").live({ orderBy: [{ field: "rank", dir: "asc" }] });
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    const { subId } = JSON.parse(ws.sent[0]!);
    const records = [
      rec("rooms/a/docs", "z", { rank: 9 }),
      rec("rooms/b/docs", "a", { rank: 9 }),
      rec("rooms/c/docs", "a", { rank: "10" }),
    ];
    ws.deliver({ op: "snapshot", subId, seq: 3, records });
    const paths = () => live.getSnapshot().records.map((r) => r.path);
    expect(paths()).toEqual(["rooms/a/docs/z", "rooms/b/docs/a", "rooms/c/docs/a"]);
    ws.deliver({ op: "event", subId, seq: 4, event: "update", record: rec("rooms/c/docs", "a", { rank: 8 }) });
    expect(paths()).toEqual(["rooms/c/docs/a", "rooms/a/docs/z", "rooms/b/docs/a"]);
    live.close();
  });

  it("multiplexes multiple live queries onto one WebSocket and resumes gaplessly with afterSeq on reconnect", async () => {
    vi.useFakeTimers();

    const db = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      getToken: () => "tok_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
    });

    const issues = db.collection("issues").live();
    const projects = db.collection("projects").live();

    // Only one WebSocket created for both subscriptions
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    await flushMicrotasks();

    const sentFrames = ws1.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
    expect(sentFrames[0]?.op).toBe("auth");
    expect(sentFrames[1]?.collection).toBe("issues");
    expect(sentFrames[2]?.collection).toBe("projects");

    const issuesSubId = String(sentFrames[1]!.subId);
    const projectsSubId = String(sentFrames[2]!.subId);

    ws1.deliver({ op: "snapshot", subId: issuesSubId, seq: 20, records: [rec("issues", "i_1", { title: "A" })] });
    ws1.deliver({ op: "snapshot", subId: projectsSubId, seq: 20, records: [rec("projects", "p_1", { name: "Core" })] });

    // Adding a third subscription while open reuses ws1 immediately
    const labels = db.collection("labels").live();
    expect(MockWebSocket.instances).toHaveLength(1);
    const labelFrame = JSON.parse(ws1.sent[3]!) as { subId: string; collection: string };
    expect(labelFrame.collection).toBe("labels");

    // Closing one query sends unsubscribe but keeps ws1 open
    labels.close();
    expect(ws1.closed).toBe(false);
    expect(JSON.parse(ws1.sent[4]!)).toEqual({ op: "unsubscribe", subId: labelFrame.subId });

    // Simulate network drop -> exponential backoff reconnect -> gapless afterSeq resume
    ws1.drop();
    vi.advanceTimersByTime(250);
    expect(MockWebSocket.instances).toHaveLength(2);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    await flushMicrotasks();

    const resumed = ws2.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
    expect(resumed[0]?.op).toBe("auth");
    expect(resumed[1]).toMatchObject({ op: "subscribe", subId: issuesSubId, includeInitial: false, afterSeq: 20 });
    expect(resumed[2]).toMatchObject({ op: "subscribe", subId: projectsSubId, includeInitial: false, afterSeq: 20 });

    // Closing remaining queries closes ws2
    issues.close();
    expect(ws2.closed).toBe(false);
    projects.close();
    expect(ws2.closed).toBe(true);
  });

  it("auto-resyncs on SUBSCRIPTION_OVERFLOW without clearing existing records until fresh snapshot arrives", async () => {
    const db = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
    });

    const live = db.liveTree("issues/i_1");
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();

    const firstSub = JSON.parse(ws.sent[0]!) as { subId: string };
    ws.deliver({
      op: "snapshot",
      subId: firstSub.subId,
      seq: 5,
      records: [rec("issues/i_1/comments", "c_1", { body: "first" })],
    });
    expect(live.getSnapshot().records).toHaveLength(1);

    ws.deliver({
      op: "overflow",
      subId: firstSub.subId,
      seq: 99,
      skipped: 94,
      reason: "backlog_expired",
      code: "SUBSCRIPTION_OVERFLOW",
      message: "Compacted",
      resyncRequired: true,
    });

    // Keeps existing data visible during resync
    expect(live.getSnapshot().status).toBe("reconnecting");
    expect(live.getSnapshot().records).toHaveLength(1);

    // Sent fresh subscribe with includeInitial: true and unsubscribed old sub on the same socket
    expect(MockWebSocket.instances).toHaveLength(1);
    const resub = JSON.parse(ws.sent[1]!) as { op: string; subId: string; includeInitial: boolean; afterSeq?: number };
    const unsub = JSON.parse(ws.sent[2]!) as { op: string; subId: string };
    expect(resub.op).toBe("subscribe");
    expect(resub.includeInitial).toBe(true);
    expect(resub.afterSeq).toBeUndefined();
    expect(unsub).toEqual({ op: "unsubscribe", subId: firstSub.subId });

    ws.deliver({
      op: "snapshot",
      subId: resub.subId,
      seq: 100,
      records: [
        rec("issues/i_1/comments", "c_1", { body: "first" }),
        rec("issues/i_1/comments", "c_2", { body: "second" }),
      ],
    });
    expect(live.getSnapshot().status).toBe("live");
    expect(live.getSnapshot().records).toHaveLength(2);
    expect(live.getSnapshot().seq).toBe(100);
    live.close();
  });

  it("keys collectionGroup records by path so duplicate IDs across subcollections do not collide", async () => {
    const db = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
    });

    const comments = db.collectionGroup("comments").live();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();

    const sub = JSON.parse(ws.sent[0]!) as { subId: string };
    ws.deliver({
      op: "snapshot",
      subId: sub.subId,
      seq: 3,
      records: [
        rec("issues/i_1/comments", "c_1", { body: "on i_1" }),
        rec("issues/i_2/comments", "c_1", { body: "on i_2" }),
      ],
    });

    expect(comments.getSnapshot().records).toHaveLength(2);
    expect(comments.getSnapshot().byPath.size).toBe(2);
    comments.close();
  });

  it("applies optimistic create/update/delete across filtered queries, holds until commitSeq arrives, and rolls back on error", async () => {
    let resolveUpdate!: (v: RecordEnvelope) => void;
    let rejectDelete!: (e: Error) => void;
    let lastCreateId: string | undefined;

    class FakeDb extends RpcTarget {
      async create(collection: string, data: Record<string, unknown>, opts?: { id?: string }) {
        lastCreateId = opts?.id;
        return rec(collection, opts?.id ?? "rec_srv", data, { commitSeq: 11 });
      }
      async update() {
        return new Promise<RecordEnvelope>((resolve) => {
          resolveUpdate = resolve;
        });
      }
      async delete() {
        return new Promise<{ deleted: true; path: string; commitSeq?: number }>((_, reject) => {
          rejectDelete = reject;
        });
      }
      async batch(operations: BatchOperation[]) {
        return { results: operations.map(() => ({ ok: true })), commitSeq: 15 };
      }
    }
    class FakeOrg extends RpcTarget {
      site() {
        return new FakeDb();
      }
    }
    class FakeRoot extends RpcTarget {
      authenticate() {
        return new FakeOrg();
      }
    }

    const origFetch = globalThis.fetch;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return newHttpBatchRpcResponse(req, new FakeRoot());
    }) as unknown as typeof globalThis.fetch;
    globalThis.fetch = mockFetch;

    try {
      const db = createClient({
        url: "https://api.flamingo.dev",
        orgId: "org_1",
        siteId: "site_1",
        getToken: () => "tok_1",
        fetch: mockFetch,
        WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
        cache: false,
      });

      const todoQ = db.collection("issues").live({ where: { status: { $eq: "todo" } } });
      const doneQ = db.collection("issues").live({ where: { status: { $eq: "done" } } });

      const ws = MockWebSocket.instances[0]!;
      ws.open();
      await flushMicrotasks();

      const todoSub = JSON.parse(ws.sent[1]!) as { subId: string };
      const doneSub = JSON.parse(ws.sent[2]!) as { subId: string };

      const initialIssue = rec("issues", "i_1", { title: "Ship it", status: "todo", votes: 1, tags: ["dx"] });
      ws.deliver({ op: "snapshot", subId: todoSub.subId, seq: 10, records: [initialIssue] });
      ws.deliver({ op: "snapshot", subId: doneSub.subId, seq: 10, records: [] });

      // 1. Optimistic create (client mints ULID and passes it to server)
      const createPromise = db.collection("issues").create({ title: "New task", status: "todo", votes: 0 });
      await Promise.resolve();
      expect(todoQ.getSnapshot().records.map((r) => r.data.title)).toEqual(["Ship it", "New task"]);
      expect(todoQ.getSnapshot().hasPending).toBe(true);
      const created = await createPromise;
      expect(lastCreateId).toMatch(/^rec_/);
      expect(created.id).toBe(lastCreateId);
      // Still pending until WS delivers seq 11 (zero snap-back!)
      expect(todoQ.getSnapshot().hasPending).toBe(true);
      ws.deliver({ op: "event", subId: todoSub.subId, seq: 11, event: "create", record: created });
      expect(todoQ.getSnapshot().hasPending).toBe(false);

      // 2. Cross-query optimistic update with atomic ops: moves i_1 from todoQ -> doneQ at 0ms!
      const updatePromise = db.collection("issues").update("i_1", {
        status: "done",
        votes: op.inc(2),
        tags: op.addUnique(["shipped"]),
      });
      await Promise.resolve();

      expect(todoQ.getSnapshot().byId.has("i_1")).toBe(false);
      expect(doneQ.getSnapshot().byId.get("i_1")?.data).toEqual({
        title: "Ship it",
        status: "done",
        votes: 3,
        tags: ["dx", "shipped"],
      });
      expect(doneQ.getSnapshot().hasPending).toBe(true);

      // RPC resolves with commitSeq: 12 BEFORE WS event arrives -> stays in doneQ with zero flicker!
      await expect.poll(() => typeof resolveUpdate).toBe("function");
      const confirmedRec = rec(
        "issues",
        "i_1",
        { title: "Ship it", status: "done", votes: 3, tags: ["dx", "shipped"] },
        { version: 2, commitSeq: 12 },
      );
      resolveUpdate(confirmedRec);
      await updatePromise;
      expect(doneQ.getSnapshot().byId.has("i_1")).toBe(true);
      expect(doneQ.getSnapshot().hasPending).toBe(true);

      // Now WS delivers seq 12 to both queries -> pending watermark clears cleanly
      ws.deliver({ op: "event", subId: todoSub.subId, seq: 12, event: "leave", record: initialIssue });
      ws.deliver({ op: "event", subId: doneSub.subId, seq: 12, event: "enter", record: confirmedRec });
      expect(doneQ.getSnapshot().hasPending).toBe(false);
      expect(doneQ.getSnapshot().byId.get("i_1")?.version).toBe(2);

      // 3. Optimistic delete -> server rejects -> automatic rollback restores i_1!
      const delPromise = db.collection("issues").delete("i_1");
      expect(doneQ.getSnapshot().byId.has("i_1")).toBe(false);
      await expect.poll(() => typeof rejectDelete).toBe("function");
      rejectDelete(new FlamingoError("RULE_DENIED", "Not allowed"));
      await expect(delPromise).rejects.toThrow("Not allowed");
      expect(doneQ.getSnapshot().byId.has("i_1")).toBe(true);
      expect(doneQ.getSnapshot().hasPending).toBe(false);

      todoQ.close();
      doneQ.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("hydrates instantly from persistent cache, resumes via afterSeq, and evicts cache on RULE_DENIED", async () => {
    const cache = new InMemoryCacheStorage();

    // First session: loads snapshot and persists to cache
    const db1 = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
      cache,
    });
    const q1 = db1.collection("tasks").live();
    await flushMicrotasks();
    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    await flushMicrotasks();

    const sub1 = JSON.parse(ws1.sent[0]!) as { subId: string };
    ws1.deliver({
      op: "snapshot",
      subId: sub1.subId,
      seq: 42,
      records: [rec("tasks", "t_1", { title: "Cached task" })],
    });
    await flushMicrotasks();
    q1.close();

    // Second session (page reload): hydrates from cache immediately and subscribes with afterSeq: 42
    const db2 = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
      cache,
    });
    const q2 = db2.collection("tasks").live();
    await flushMicrotasks();

    expect(q2.getSnapshot().fromCache).toBe(true);
    expect(q2.getSnapshot().status).toBe("reconnecting");
    expect(q2.getSnapshot().records.map((r) => r.data.title)).toEqual(["Cached task"]);

    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    await flushMicrotasks();

    const sub2 = JSON.parse(ws2.sent[0]!) as { subId: string; afterSeq?: number; includeInitial: boolean };
    expect(sub2.afterSeq).toBe(42);
    expect(sub2.includeInitial).toBe(false);

    // Server sends `subscribed` first (still reconnecting!) and only flips to live after `synced`
    ws2.deliver({ op: "subscribed", subId: sub2.subId, queryHash: "col:tasks:{}" });
    expect(q2.getSnapshot().status).toBe("reconnecting");
    expect(q2.getSnapshot().fromCache).toBe(true);
    ws2.deliver({ op: "synced", subId: sub2.subId, seq: 42 });
    expect(q2.getSnapshot().status).toBe("live");
    expect(q2.getSnapshot().fromCache).toBe(false);
    expect(q2.getSnapshot().records).toHaveLength(1);

    // If access is later revoked with RULE_DENIED, cached records are cleared and evicted
    ws2.deliver({ op: "error", subId: sub2.subId, code: "RULE_DENIED", message: "Access revoked" });
    await flushMicrotasks();
    expect(q2.getSnapshot().status).toBe("error");
    expect(q2.getSnapshot().records).toHaveLength(0);
    q2.close();

    // Confirm cache was actually evicted
    const db3 = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
      cache,
    });
    const q3 = db3.collection("tasks").live();
    await flushMicrotasks();
    expect(q3.getSnapshot().fromCache).toBe(false);
    expect(q3.getSnapshot().records).toHaveLength(0);
    q3.close();
  });

  it("deduplicates identical live() queries with ref-counting and restores last snapshot on re-mount", async () => {
    const db = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
      cache: false,
    });

    const a = db.collection("projects").live({ limit: 50 });
    const b = db.collection("projects").live({ limit: 50 });

    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    await flushMicrotasks();

    // Only ONE subscribe frame sent for both handles
    expect(ws1.sent).toHaveLength(1);
    const sub1 = JSON.parse(ws1.sent[0]!) as { subId: string };
    ws1.deliver({ op: "snapshot", subId: sub1.subId, seq: 7, records: [rec("projects", "p_1", { name: "Core" })] });

    expect(a.getSnapshot().records).toHaveLength(1);
    expect(b.getSnapshot().records).toHaveLength(1);

    // Closing `a` leaves `b` live and socket open
    a.close();
    expect(ws1.closed).toBe(false);
    expect(b.getSnapshot().status).toBe("live");

    // Closing `b` saves lastSnapshot and closes socket
    b.close();
    expect(ws1.closed).toBe(true);

    // Re-mounting immediately shows cached records and resumes with afterSeq: 7
    const c = db.collection("projects").live({ limit: 50 });
    expect(c.getSnapshot().fromCache).toBe(true);
    expect(c.getSnapshot().records[0]?.data.name).toBe("Core");

    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    await flushMicrotasks();
    const sub2 = JSON.parse(ws2.sent[0]!) as { afterSeq?: number; includeInitial: boolean };
    expect(sub2.afterSeq).toBe(7);
    expect(sub2.includeInitial).toBe(false);

    // If re-mounted query gets RULE_DENIED, closing it evicts lastSnapshots so denied rows never return
    const sub2Full = JSON.parse(ws2.sent[0]!) as { subId: string };
    ws2.deliver({ op: "error", subId: sub2Full.subId, code: "RULE_DENIED", message: "Revoked" });
    expect(c.getSnapshot().status).toBe("error");
    expect(c.getSnapshot().records).toHaveLength(0);
    c.close();

    const d = db.collection("projects").live({ limit: 50 });
    expect(d.getSnapshot().fromCache).toBe(false);
    expect(d.getSnapshot().records).toHaveLength(0);
    d.close();
  });

  it("drops late frames for closed subIds, prevents double-applied increments via clientMutationId, preserves keyed batch hashes, recovers from token failures, and handles schema throws", async () => {
    vi.useFakeTimers();

    // 1. Late frame for closed sub A must NEVER overwrite remaining sub B (#4556)
    const dbMux = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
      cache: false,
    });
    const subA = dbMux.collection("alpha").live();
    const subB = dbMux.collection("beta").live();
    const wsMux = MockWebSocket.instances[0]!;
    wsMux.open();
    await flushMicrotasks();

    const frameA = JSON.parse(wsMux.sent[0]!) as { subId: string };
    const frameB = JSON.parse(wsMux.sent[1]!) as { subId: string };
    wsMux.deliver({ op: "snapshot", subId: frameB.subId, seq: 5, records: [rec("beta", "b_1", { v: 1 })] });
    subA.close();
    // Late in-flight snapshot for closed subA arrives while only subB remains
    wsMux.deliver({ op: "snapshot", subId: frameA.subId, seq: 99, records: [rec("alpha", "a_1", { v: 9 })] });
    expect(subB.getSnapshot().records.map((r) => r.id)).toEqual(["b_1"]);
    expect(subB.getSnapshot().seq).toBe(5);
    subB.close();

    // 2. Token provider rejection recovers via reconnect backoff (#4563)
    let tokenAttempts = 0;
    const dbAuth = createClient({
      url: "https://api.flamingo.dev",
      orgId: "org_1",
      siteId: "site_1",
      getToken: async () => {
        tokenAttempts += 1;
        if (tokenAttempts === 1) throw new Error("transient refresh failure");
        return "fresh_tok";
      },
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
      cache: false,
    });
    const qAuth = dbAuth.collection("items").live();
    const wsFail = MockWebSocket.instances[1]!;
    wsFail.open();
    await flushMicrotasks();
    expect(wsFail.closed).toBe(true);

    vi.advanceTimersByTime(250);
    const wsRetry = MockWebSocket.instances[2]!;
    wsRetry.open();
    await flushMicrotasks();
    expect(JSON.parse(wsRetry.sent[0]!)).toEqual({ op: "auth", token: "fresh_tok", sessionId: undefined });
    expect(JSON.parse(wsRetry.sent[1]!).collection).toBe("items");
    qAuth.close();

    vi.useRealTimers();

    // 3. WS event arriving BEFORE RPC reply does not double-apply $inc (#4558),
    //    keyed batch preserves implicit create IDs (#4557), and strict schema does not strand mutations (#4559)
    let capturedMutId: string | undefined;
    let resolveInc!: (r: RecordEnvelope) => void;
    const seenBatches: BatchOperation[][] = [];

    class FakeDb2 extends RpcTarget {
      async update(_path: string, _patch: Record<string, unknown>, opts?: { clientMutationId?: string }) {
        capturedMutId = opts?.clientMutationId;
        return new Promise<RecordEnvelope>((resolve) => {
          resolveInc = resolve;
        });
      }
      async create(collection: string, data: Record<string, unknown>, opts?: { id?: string }) {
        return rec(collection, opts?.id ?? "rec_srv", { ...data, serverField: "ok" }, { commitSeq: 20 });
      }
      async batch(operations: BatchOperation[]) {
        seenBatches.push(operations);
        return { results: operations.map(() => ({ ok: true })), commitSeq: 25 };
      }
    }
    class FakeOrg2 extends RpcTarget {
      site() {
        return new FakeDb2();
      }
    }
    class FakeRoot2 extends RpcTarget {
      authenticate() {
        return new FakeOrg2();
      }
    }

    const origFetch = globalThis.fetch;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      return newHttpBatchRpcResponse(req, new FakeRoot2());
    }) as unknown as typeof globalThis.fetch;
    globalThis.fetch = mockFetch;

    try {
      const dbOps = createClient({
        url: "https://api.flamingo.dev",
        orgId: "org_1",
        siteId: "site_1",
        fetch: mockFetch,
        WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
        cache: false,
      });

      const counters = dbOps.collection("counters").live();
      const wsOps = MockWebSocket.instances[MockWebSocket.instances.length - 1]!;
      wsOps.open();
      await flushMicrotasks();
      const cntSub = JSON.parse(wsOps.sent[0]!) as { subId: string };
      wsOps.deliver({
        op: "snapshot",
        subId: cntSub.subId,
        seq: 10,
        records: [rec("counters", "c_1", { count: 0 })],
      });

      // Start $inc(1): optimistic count immediately becomes 1
      const incPromise = dbOps.collection("counters").update("c_1", { count: op.inc(1) });
      expect(counters.getSnapshot().byId.get("c_1")?.data.count).toBe(1);
      await expect.poll(() => typeof capturedMutId).toBe("string");

      // WS event arrives BEFORE RPC resolves, echoing clientMutationId -> count stays 1 (NEVER 2!)
      const incremented = rec("counters", "c_1", { count: 1 }, { version: 2, commitSeq: 11 });
      wsOps.deliver({
        op: "event",
        subId: cntSub.subId,
        seq: 11,
        event: "update",
        record: incremented,
        clientMutationId: capturedMutId,
      });
      expect(counters.getSnapshot().byId.get("c_1")?.data.count).toBe(1);
      expect(counters.getSnapshot().hasPending).toBe(false);

      resolveInc(incremented);
      await incPromise;
      expect(counters.getSnapshot().byId.get("c_1")?.data.count).toBe(1);

      // Keyed batch with implicit create ID: does NOT inject a random ID so retries hash identically
      await dbOps.batch([{ op: "create", collection: "logs", data: { msg: "hi" } }], { idempotencyKey: "k_1" });
      await dbOps.batch([{ op: "create", collection: "logs", data: { msg: "hi" } }], { idempotencyKey: "k_1" });
      expect(seenBatches[0]).toEqual([{ op: "create", collection: "logs", data: { msg: "hi" } }]);
      expect(seenBatches[1]).toEqual(seenBatches[0]);

      // Schema rejecting an optimistic candidate does not throw out of create() or strand the mutation
      const strictSchema = {
        parse: (v: unknown) => {
          const obj = v as Record<string, unknown>;
          if (typeof obj.serverField !== "string") throw new Error("missing serverField");
          return obj as { title: string; serverField: string };
        },
      };
      const strictCol = dbOps.collection("strict", { schema: strictSchema });
      const strictLive = strictCol.live();
      const createdStrict = await strictCol.create({ title: "hello" });
      expect(createdStrict.data.serverField).toBe("ok");
      strictLive.close();
      counters.close();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  function createFakeDocument(initialState: "visible" | "hidden" = "visible") {
    let visibilityState = initialState;
    const listeners = new Set<() => void>();
    const addEventListener = vi.fn((type: string, fn: () => void) => {
      if (type === "visibilitychange") listeners.add(fn);
    });
    const removeEventListener = vi.fn((type: string, fn: () => void) => {
      if (type === "visibilitychange") listeners.delete(fn);
    });
    const doc = {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener,
      removeEventListener,
    };
    const setVisibility = (next: "visible" | "hidden") => {
      visibilityState = next;
      for (const fn of [...listeners]) fn();
    };
    return { doc, listeners, addEventListener, removeEventListener, setVisibility };
  }

  function assetRef(id: string, expiresAtMs: number) {
    return {
      $asset: id,
      url: `https://api.flamingo.dev/v1/assets/get/${id}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  it("finds earliest valid $asset.expiresAt across nested objects/arrays and guards cycles/depth", () => {
    const base = Date.UTC(2026, 11, 18, 12, 0, 0);
    const cyclic: Record<string, unknown> = { label: "loop" };
    cyclic.self = cyclic;

    // Build an object nested deeper than depth 12
    let deep: Record<string, unknown> = { file: assetRef("ast_deep", base + 1_000) };
    for (let i = 0; i < 14; i++) deep = { nested: deep };

    const records: RecordEnvelope[] = [
      rec("media", "m_1", {
        cover: assetRef("ast_late", base + 3_600_000),
        invalid: { $asset: "ast_bad", url: "https://x", expiresAt: "not-a-date" },
        unhydrated: { $asset: "ast_raw" },
        cyclic,
        deep,
      }),
      rec("media", "m_2", {
        nested: {
          gallery: [
            { caption: "first", thumb: assetRef("ast_mid", base + 1_800_000) },
            { caption: "second", thumb: assetRef("ast_early", base + 600_000) },
          ],
        },
      }),
    ];

    expect(earliestAssetExpiryMs(records)).toBe(base + 600_000);
    expect(earliestAssetExpiryMs([rec("media", "m_empty", { title: "plain" })])).toBeNull();
  });

  it("schedules automatic resync 2 minutes before earliest $asset.expiresAt across nested fields when visible", async () => {
    vi.useFakeTimers();
    const base = Date.UTC(2026, 11, 18, 12, 0, 0);
    vi.setSystemTime(base);

    const { doc } = createFakeDocument("visible");
    vi.stubGlobal("document", doc);

    const db = createClient({ ...config, cache: false });
    const live = db.collection("media").live();
    const unsub = live.subscribe(() => {});

    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();

    const firstSub = JSON.parse(ws.sent[0]!) as { subId: string };
    ws.deliver({
      op: "snapshot",
      subId: firstSub.subId,
      seq: 1,
      records: [
        rec("media", "m_1", { video: assetRef("ast_1", base + 3_600_000) }),
        rec("media", "m_2", {
          slides: [
            { image: assetRef("ast_2", base + 1_800_000) },
            { nested: { thumb: assetRef("ast_3", base + 900_000) } },
          ],
        }),
      ],
    });

    // Earliest is +15m (900_000ms); refresh lead is 2m (120_000ms) -> fires at 780_000ms.
    await vi.advanceTimersByTimeAsync(779_999);
    expect(ws.sent).toHaveLength(1);
    expect(live.getSnapshot().status).toBe("live");

    await vi.advanceTimersByTimeAsync(1);
    expect(live.getSnapshot().status).toBe("reconnecting");
    expect(ws.sent).toHaveLength(3);
    const resub = JSON.parse(ws.sent[1]!) as { op: string; subId: string; includeInitial: boolean };
    const unsubFrame = JSON.parse(ws.sent[2]!) as { op: string; subId: string };
    expect(resub).toMatchObject({ op: "subscribe", includeInitial: true });
    expect(unsubFrame).toEqual({ op: "unsubscribe", subId: firstSub.subId });

    // Server delivers fresh 1h URLs -> next resync scheduled 58m later.
    const refreshedAt = Date.now();
    ws.deliver({
      op: "snapshot",
      subId: resub.subId,
      seq: 2,
      records: [rec("media", "m_1", { video: assetRef("ast_1", refreshedAt + 3_600_000) })],
    });
    expect(live.getSnapshot().status).toBe("live");

    await vi.advanceTimersByTimeAsync(3_479_999);
    expect(ws.sent).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sent).toHaveLength(5);

    unsub();
    live.close();
  });

  it("pauses asset refresh timers while hidden and immediately resyncs on visibilitychange when stale", async () => {
    vi.useFakeTimers();
    const base = Date.UTC(2026, 11, 18, 12, 0, 0);
    vi.setSystemTime(base);

    const { doc, setVisibility } = createFakeDocument("hidden");
    vi.stubGlobal("document", doc);

    const db = createClient({ ...config, cache: false });
    const live = db.collection("media").live();
    const unsub = live.subscribe(() => {});

    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();

    const firstSub = JSON.parse(ws.sent[0]!) as { subId: string };
    ws.deliver({
      op: "snapshot",
      subId: firstSub.subId,
      seq: 1,
      records: [rec("media", "m_1", { video: assetRef("ast_1", base + 3_600_000) })],
    });

    // Hidden tab must not arm any background timer, even past expiry (overnight).
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(8 * 3_600_000);
    expect(ws.sent).toHaveLength(1);

    // Flipping back to visible with an expired $asset triggers resync immediately.
    setVisibility("visible");
    expect(live.getSnapshot().status).toBe("reconnecting");
    expect(ws.sent).toHaveLength(3);
    const secondSub = JSON.parse(ws.sent[1]!) as { op: string; subId: string; includeInitial: boolean };
    expect(secondSub).toMatchObject({ op: "subscribe", includeInitial: true });

    // Deliver fresh 1h URLs while visible -> timer arms, then hiding clears it,
    // and returning before the 2m lead schedules the remaining wait without immediate resync.
    const now2 = Date.now();
    ws.deliver({
      op: "snapshot",
      subId: secondSub.subId,
      seq: 2,
      records: [rec("media", "m_1", { video: assetRef("ast_1", now2 + 3_600_000) })],
    });
    expect(vi.getTimerCount()).toBe(1);

    setVisibility("hidden");
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(600_000); // 10m elapsed, 48m left until lead threshold
    expect(ws.sent).toHaveLength(3);

    setVisibility("visible");
    expect(ws.sent).toHaveLength(3); // Still fresh, no immediate resync
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(2_879_999);
    expect(ws.sent).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sent).toHaveLength(5);

    unsub();
    live.close();
  });

  it("enforces the 15s backoff guard so already-expired $asset timestamps never tight-loop", async () => {
    vi.useFakeTimers();
    const base = Date.UTC(2026, 11, 18, 12, 0, 0);
    vi.setSystemTime(base);

    const { doc, setVisibility } = createFakeDocument("visible");
    vi.stubGlobal("document", doc);

    const db = createClient({ ...config, cache: false });
    const live = db.collection("media").live();
    const unsub = live.subscribe(() => {});

    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();

    const sub1 = JSON.parse(ws.sent[0]!) as { subId: string };
    // Simulate client clock skew where server's expiresAt appears already expired
    const staleRecord = () => rec("media", "m_1", { video: assetRef("ast_1", base - 60_000) });
    ws.deliver({ op: "snapshot", subId: sub1.subId, seq: 1, records: [staleRecord()] });

    // First automatic resync fires on next tick (delay 0)
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.sent).toHaveLength(3);
    const sub2 = JSON.parse(ws.sent[1]!) as { subId: string };

    // Server replies with an already-expired timestamp again
    ws.deliver({ op: "snapshot", subId: sub2.subId, seq: 2, records: [staleRecord()] });

    // Even hiding/showing tab within 15s must respect the 15s backoff guard
    await vi.advanceTimersByTimeAsync(5_000);
    setVisibility("hidden");
    setVisibility("visible");
    expect(ws.sent).toHaveLength(3);

    // Still no second resync at 14,999ms since the first refresh
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ws.sent).toHaveLength(3);

    // At exactly 15,000ms since the first refresh, second resync fires
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sent).toHaveLength(5);

    unsub();
    live.close();
  });

  it("cleans up asset refresh timers and visibilitychange listener on close()", async () => {
    vi.useFakeTimers();
    const base = Date.UTC(2026, 11, 18, 12, 0, 0);
    vi.setSystemTime(base);

    const { doc, listeners, addEventListener, removeEventListener, setVisibility } = createFakeDocument("visible");
    vi.stubGlobal("document", doc);

    const db = createClient({ ...config, cache: false });
    const live = db.collection("media").live();
    const unsub = live.subscribe(() => {});

    expect(addEventListener).toHaveBeenCalledTimes(1);
    expect(addEventListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(listeners.size).toBe(1);

    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();

    const sub = JSON.parse(ws.sent[0]!) as { subId: string };
    ws.deliver({
      op: "snapshot",
      subId: sub.subId,
      seq: 1,
      records: [rec("media", "m_1", { video: assetRef("ast_1", base + 3_600_000) })],
    });
    expect(vi.getTimerCount()).toBe(1);

    unsub();
    live.close();

    expect(vi.getTimerCount()).toBe(0);
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(removeEventListener).toHaveBeenCalledWith("visibilitychange", addEventListener.mock.calls[0]![1]);
    expect(listeners.size).toBe(0);

    // Advancing timers and toggling visibility after close must do nothing
    setVisibility("hidden");
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("reports an error and transitions live status to 'error' after 3 consecutive failed WebSocket handshakes (H1)", async () => {
    vi.useFakeTimers();
    const db = createClient({ ...config, cache: false });
    const onError = vi.fn();
    const unsubRaw = db.collection("tasks").subscribe({ includeInitial: true }, { onError });
    const live = db.collection("tasks").live();

    // Attempt 1 fails handshake (close fires without open ever firing)
    expect(MockWebSocket.instances).toHaveLength(1);
    MockWebSocket.instances[0]!.drop();
    expect(onError).not.toHaveBeenCalled();
    expect(live.getSnapshot().status).toBe("connecting");

    // Attempt 2 fails handshake
    await vi.advanceTimersByTimeAsync(250);
    expect(MockWebSocket.instances).toHaveLength(2);
    MockWebSocket.instances[1]!.drop();
    expect(onError).not.toHaveBeenCalled();
    expect(live.getSnapshot().status).toBe("connecting");

    // Attempt 3 fails handshake -> must notify onError and transition live query status to "error"
    await vi.advanceTimersByTimeAsync(500);
    expect(MockWebSocket.instances).toHaveLength(3);
    MockWebSocket.instances[2]!.drop();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(FlamingoError);
    expect(live.getSnapshot().status).toBe("error");
    expect(live.getSnapshot().error).toBeInstanceOf(FlamingoError);

    unsubRaw();
    live.close();
  });

  it("ignores stale out-of-order events with older record.version and holds replayAfter until synced (H2)", async () => {
    vi.useFakeTimers();
    const cache = new InMemoryCacheStorage();
    const db = createClient({ ...config, cache });

    // Seed initial snapshot at seq 3 with version 1
    const live1 = db.collection("tasks").live();
    await flushMicrotasks();
    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    await flushMicrotasks();
    const sub1 = JSON.parse(ws1.sent[0]!) as { subId: string };
    ws1.deliver({
      op: "snapshot",
      subId: sub1.subId,
      seq: 3,
      records: [rec("tasks", "t1", { title: "v1" }, { version: 1 })],
    });
    await vi.advanceTimersByTimeAsync(200);
    live1.close();

    // Reload: resumes from cache with afterSeq: 3
    const db2 = createClient({ ...config, cache });
    const live2 = db2.collection("tasks").live();
    await flushMicrotasks();
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    await flushMicrotasks();
    const sub2 = JSON.parse(ws2.sent[0]!) as { subId: string; afterSeq?: number };
    expect(sub2.afterSeq).toBe(3);

    ws2.deliver({ op: "subscribed", subId: sub2.subId, queryHash: "qh", seq: 4 });
    // Feed out-of-order newer event (seq: 5, version 3), then stale replay event (seq: 4, version 2), then synced(4)
    ws2.deliver({
      op: "event",
      subId: sub2.subId,
      seq: 5,
      event: "update",
      record: rec("tasks", "t1", { title: "v3" }, { version: 3 }),
    });
    ws2.deliver({
      op: "event",
      subId: sub2.subId,
      seq: 4,
      event: "update",
      record: rec("tasks", "t1", { title: "v2" }, { version: 2 }),
    });
    ws2.deliver({ op: "synced", subId: sub2.subId, seq: 4 });

    expect(live2.getSnapshot().byId.get("t1")?.version).toBe(3);
    expect(live2.getSnapshot().byId.get("t1")?.data).toEqual({ title: "v3" });
    expect(live2.getSnapshot().status).toBe("live");
    expect(live2.getSnapshot().seq).toBe(5);

    live2.close();
  });

  it("does not advance SharedRealtimeSocket replayAfter past an un-synced out-of-order event on reconnect (H2)", async () => {
    vi.useFakeTimers();
    const db = createClient({ ...config, cache: false });
    const unsub = db.collection("tasks").subscribe({ includeInitial: false, afterSeq: 3 }, {});
    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    await flushMicrotasks();
    const sub1 = JSON.parse(ws1.sent[0]!) as { subId: string; afterSeq?: number };
    expect(sub1.afterSeq).toBe(3);

    ws1.deliver({ op: "subscribed", subId: sub1.subId, queryHash: "qh", seq: 4 });
    // Out-of-order event seq=5 arrives BEFORE synced(4), then socket drops before seq=4 / synced arrives
    ws1.deliver({
      op: "event",
      subId: sub1.subId,
      seq: 5,
      event: "update",
      record: rec("tasks", "t1", { title: "v3" }, { version: 3 }),
    });
    ws1.drop();

    await vi.advanceTimersByTimeAsync(250);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    await flushMicrotasks();
    const resumed = JSON.parse(ws2.sent[0]!) as { subId: string; afterSeq?: number };
    expect(resumed.afterSeq).toBe(3);

    unsub();
  });

  it("ignores pre-snapshot live events so they never poison persistent cache or skip the initial snapshot on reconnect", async () => {
    vi.useFakeTimers();
    const store = new Map<string, string>();
    const cache = {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => {
        store.set(k, v);
      },
      delete: async (k: string) => {
        store.delete(k);
      },
      clear: async () => {
        store.clear();
      },
    };

    const db = createClient({ ...config, cache });
    const live = db.collection("videos").live({ orderBy: [{ field: "createdAt", dir: "asc" }], limit: 50 });
    await flushMicrotasks();
    const ws1 = MockWebSocket.instances[0]!;
    ws1.open();
    await flushMicrotasks();
    const sub1 = JSON.parse(ws1.sent[0]!) as { subId: string; includeInitial?: boolean; afterSeq?: number };
    expect(sub1.includeInitial).toBe(true);
    expect(sub1.afterSeq).toBeUndefined();

    // Stray live event arrives BEFORE the initial snapshot.
    ws1.deliver({ op: "subscribed", subId: sub1.subId, queryHash: "qh", seq: 13 });
    ws1.deliver({
      op: "event",
      subId: sub1.subId,
      seq: 14,
      event: "create",
      record: rec("videos", "v14", { title: "New" }),
    });
    await vi.advanceTimersByTimeAsync(200);

    // Must not flip live, must not write a 1-record poisoned snapshot to IndexedDB.
    expect(live.getSnapshot().status).toBe("connecting");
    expect(live.getSnapshot().records).toHaveLength(0);
    expect(live.getSnapshot().seq).toBe(0);
    expect(store.size).toBe(0);

    // If the socket drops before snapshot arrives, reconnect must still ask for includeInitial: true (no afterSeq!).
    ws1.drop();
    await vi.advanceTimersByTimeAsync(250);
    const ws2 = MockWebSocket.instances[1]!;
    ws2.open();
    await flushMicrotasks();
    const sub2 = JSON.parse(ws2.sent[0]!) as { subId: string; includeInitial?: boolean; afterSeq?: number };
    expect(sub2.includeInitial).toBe(true);
    expect(sub2.afterSeq).toBeUndefined();

    // Real snapshot arrives with all records.
    ws2.deliver({
      op: "snapshot",
      subId: sub2.subId,
      seq: 14,
      records: [rec("videos", "v1", { title: "Old" }), rec("videos", "v14", { title: "New" })],
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(live.getSnapshot().status).toBe("live");
    expect(live.getSnapshot().records.map((r) => r.id)).toEqual(["v1", "v14"]);
    expect(store.size).toBe(1);
    const persisted = JSON.parse([...store.values()][0]!) as { seq: number; records: Array<{ id: string }> };
    expect(persisted.seq).toBe(14);
    expect(persisted.records.map((r) => r.id)).toEqual(["v1", "v14"]);

    live.close();
  });

  it("forces a full snapshot resync if synced arrives without a base snapshot", async () => {
    const store = new Map<string, string>();
    const cache = {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => {
        store.set(k, v);
      },
      delete: async (k: string) => {
        store.delete(k);
      },
      clear: async () => {
        store.clear();
      },
    };

    const db = createClient({ ...config, cache });
    const live = db.collection("videos").live();
    await flushMicrotasks();
    const ws = MockWebSocket.instances[0]!;
    ws.open();
    await flushMicrotasks();
    const sub1 = JSON.parse(ws.sent[0]!) as { subId: string };

    // Unexpected `synced` before any `snapshot` must trigger a fresh `includeInitial: true` resync.
    ws.deliver({ op: "synced", subId: sub1.subId, seq: 15 });
    await flushMicrotasks();

    expect(store.size).toBe(0);
    const sentFrames = ws.sent.map((raw) => JSON.parse(raw) as { op: string; subId?: string; includeInitial?: boolean; afterSeq?: number });
    const resyncSub = sentFrames.find((f) => f.op === "subscribe" && f.subId !== sub1.subId);
    expect(resyncSub).toMatchObject({ op: "subscribe", includeInitial: true });
    expect(resyncSub?.afterSeq).toBeUndefined();

    live.close();
  });
});
