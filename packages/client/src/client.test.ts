import { describe, expect, it, vi } from "vitest";
import { newHttpBatchRpcResponse, RpcTarget } from "capnweb";
import { Asset, createClient, op, ref } from "./index.ts";

class FakeDbTarget extends RpcTarget {
  async create(collection: string, data: Record<string, unknown>) {
    return {
      id: "rec_1",
      path: `${collection}/rec_1`,
      collection,
      version: 1,
      createdAt: "2026-12-04T20:00:00.000Z",
      updatedAt: "2026-12-04T20:00:00.000Z",
      ownerId: "agt_1",
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      data,
    };
  }
}

class FakeTenantTarget extends RpcTarget {
  async database() {
    return new FakeDbTarget();
  }
}

class FakeRootTarget extends RpcTarget {
  async authenticate() {
    return new FakeTenantTarget();
  }
}

describe("@flamingo/client (Cap'n Web RPC + Assets)", () => {
  it("pipelines authenticate -> database -> create over Cap'n Web HTTP batch and uploads <1MB Asset", async () => {
    const origFetch = globalThis.fetch;
    let rpcCalls = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.url.includes("/assets/upload")) {
        return new Response(JSON.stringify({ assetId: "ast_99" }), { status: 201 });
      }
      if (req.url.endsWith("/rpc")) {
        rpcCalls++;
        return newHttpBatchRpcResponse(req, new FakeRootTarget());
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof globalThis.fetch;

    globalThis.fetch = mockFetch;
    try {
      const db = createClient({
        url: "https://api.flamingo.dev",
        tenantId: "tnt_1",
        databaseId: "db_1",
        getToken: () => "token_abc",
        fetch: mockFetch,
      });

      const rec = await db.collection("posts").create({
        title: "Hello Cap'n Web",
        file: Asset.fromBytes(new TextEncoder().encode("tiny"), "note.txt", "text/plain"),
        parent: ref("boards/b1", { onDelete: "cascade" }),
        views: op.inc(1),
      });

      expect(rec.id).toBe("rec_1");
      expect(rec.data.file).toEqual({ $asset: "ast_99" });
      // authenticate + database + create executed in ONE single HTTP round-trip!
      expect(rpcCalls).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("wires subscribeTree with recursive/maxEventsPerSecond/afterSeq and surfaces SUBSCRIPTION_OVERFLOW to onOverflow or onError", async () => {
    class MockWebSocket {
      static instances: MockWebSocket[] = [];
      readonly OPEN = 1;
      readyState = 1;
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
      }

      emit(type: string, evt: { data?: string } = {}) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(evt);
        }
      }
    }

    const db = createClient({
      url: "https://api.flamingo.dev",
      tenantId: "org_1",
      databaseId: "db_1",
      getToken: () => "tok_123",
      WebSocket: MockWebSocket as unknown as typeof globalThis.WebSocket,
    });

    // 1. With onOverflow callback provided
    const overflows: Array<{ skipped: number; reason: string; seq: number }> = [];
    const unsub1 = db.subscribeTree(
      "boards/brd_1",
      { includeInitial: true, afterSeq: 4, maxEventsPerSecond: 10 },
      {
        onOverflow: (info) => overflows.push(info),
      },
    );

    const ws1 = MockWebSocket.instances[0]!;
    ws1.emit("open");
    await Promise.resolve();
    await Promise.resolve();

    const subFrame = JSON.parse(ws1.sent[1]!) as Record<string, unknown>;
    expect(subFrame.op).toBe("subscribe");
    expect(subFrame.collection).toBe("boards/brd_1");
    expect(subFrame.recursive).toBe(true);
    expect(subFrame.collectionGroup).toBe(false);
    expect(subFrame.afterSeq).toBe(4);
    expect(subFrame.maxEventsPerSecond).toBe(10);

    ws1.emit("message", {
      data: JSON.stringify({
        op: "overflow",
        subId: subFrame.subId,
        seq: 55,
        skipped: 42,
        reason: "rate_limit",
        code: "SUBSCRIPTION_OVERFLOW",
        message: "Skipped 42 update(s).",
        resyncRequired: true,
      }),
    });
    expect(overflows).toEqual([
      expect.objectContaining({ skipped: 42, reason: "rate_limit", seq: 55, resyncRequired: true }),
    ]);
    unsub1();
    expect(ws1.closed).toBe(true);

    // 2. Without onOverflow -> escalates FlamingoError("SUBSCRIPTION_OVERFLOW") to onError
    const errors: Array<{ code: string; details: Record<string, unknown> }> = [];
    const unsub2 = db.subscribeTree(
      "boards/brd_1",
      { includeInitial: false },
      {
        onError: (err) => errors.push({ code: err.code, details: err.details }),
      },
    );
    const ws2 = MockWebSocket.instances[1]!;
    ws2.emit("open");
    await Promise.resolve();
    await Promise.resolve();
    const sub2Frame = JSON.parse(ws2.sent[1]!) as { subId: string };
    ws2.emit("message", {
      data: JSON.stringify({
        op: "overflow",
        subId: sub2Frame.subId,
        seq: 120,
        skipped: 99,
        reason: "backlog_expired",
        code: "SUBSCRIPTION_OVERFLOW",
        message: "Change log compacted.",
        resyncRequired: true,
      }),
    });
    expect(errors.length).toBe(1);
    expect(errors[0]!.code).toBe("SUBSCRIPTION_OVERFLOW");
    expect(errors[0]!.details.skipped).toBe(99);
    expect(errors[0]!.details.reason).toBe("backlog_expired");
    unsub2();
  });
});
