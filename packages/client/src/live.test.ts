import { afterEach, describe, expect, it, vi } from "vitest";
import { newHttpBatchRpcResponse, RpcTarget } from "capnweb";
import { FlamingoError, type BatchOperation, type RecordEnvelope } from "@flamingo/protocol";
import { createClient, InMemoryCacheStorage, op } from "./index.ts";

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
    vi.useRealTimers();
  });

  it("materializes snapshot + 5-event transitions in orderBy order and exposes getSnapshot/subscribe", async () => {
    const db = createClient({
      url: "https://api.flamingo.dev",
      tenantId: "org_1",
      databaseId: "db_1",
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

  it("multiplexes multiple live queries onto one WebSocket and resumes gaplessly with afterSeq on reconnect", async () => {
    vi.useFakeTimers();

    const db = createClient({
      url: "https://api.flamingo.dev",
      tenantId: "org_1",
      databaseId: "db_1",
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
      tenantId: "org_1",
      databaseId: "db_1",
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
      tenantId: "org_1",
      databaseId: "db_1",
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
    class FakeTenant extends RpcTarget {
      database() {
        return new FakeDb();
      }
    }
    class FakeRoot extends RpcTarget {
      authenticate() {
        return new FakeTenant();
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
        tenantId: "org_1",
        databaseId: "db_1",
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
      tenantId: "org_1",
      databaseId: "db_1",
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
      tenantId: "org_1",
      databaseId: "db_1",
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
      tenantId: "org_1",
      databaseId: "db_1",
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
      tenantId: "org_1",
      databaseId: "db_1",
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
      tenantId: "org_1",
      databaseId: "db_1",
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
      tenantId: "org_1",
      databaseId: "db_1",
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
    class FakeTenant2 extends RpcTarget {
      database() {
        return new FakeDb2();
      }
    }
    class FakeRoot2 extends RpcTarget {
      authenticate() {
        return new FakeTenant2();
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
        tenantId: "org_1",
        databaseId: "db_1",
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
});
