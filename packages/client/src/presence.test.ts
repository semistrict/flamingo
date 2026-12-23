import { describe, expect, it, vi } from "vitest";
import type { LiveQueryServerFrame, PresencePeer, PresenceServerFrame } from "@flamingo/protocol";
import { createClient, FlamingoError } from "./index.ts";

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly OPEN = FakeWebSocket.OPEN;
  readyState = FakeWebSocket.CONNECTING;
  readonly sent: unknown[] = [];
  readonly url: string;

  constructor(url: string) {
    super();
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  static instances: FakeWebSocket[] = [];

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  receive(frame: LiveQueryServerFrame | PresenceServerFrame): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}

describe("FlamingoClient.presence()", () => {
  it("joins a room, merges throttled cursor updates, receives peer deltas & events, and re-joins on reconnect", async () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    try {
      const db = createClient({
        url: "https://api.example.test",
        orgId: "org_1",
        siteId: "site_1",
        getToken: () => "tok_alice",
        WebSocket: FakeWebSocket as unknown as typeof WebSocket,
        cache: false,
      });

      const room = db.presence<{ cursor: { x: number; y: number } | null; tool?: string }>("canvas:1", {
        initialState: { cursor: null, tool: "pen" },
        throttleMs: 30,
      });

      const states: Array<ReturnType<typeof room.getSnapshot>> = [];
      const unsub = room.subscribe((s) => states.push(s), { immediate: true });
      const events: Array<{ event: string; payload: unknown; name: string }> = [];
      const wildcardEvents: string[] = [];
      room.onEvent<{ emoji: string }>("reaction", (msg) => {
        events.push({ event: msg.event, payload: msg.payload, name: msg.name });
      });
      room.onEvent("*", (msg) => wildcardEvents.push(msg.event));

      expect(states[0]?.status).toBe("connecting");
      expect(FakeWebSocket.instances).toHaveLength(1);
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.open();
      await vi.advanceTimersByTimeAsync(0);

      expect(ws1.sent).toEqual([
        { op: "auth", token: "tok_alice", sessionId: undefined },
        { op: "presence_join", room: "canvas:1", state: { cursor: null, tool: "pen" } },
      ]);

      const alice: PresencePeer = {
        peerId: "sock_a",
        uid: "usr_alice",
        name: "Alice",
        initials: "AL",
        joinedAt: 100,
        updatedAt: 100,
        state: { cursor: null, tool: "pen" },
      };
      const bob: PresencePeer = {
        peerId: "sock_b",
        uid: "usr_bob",
        name: "Bob",
        initials: "BO",
        joinedAt: 90,
        updatedAt: 90,
        state: { cursor: { x: 10, y: 20 } },
      };

      ws1.receive({ op: "presence_snapshot", room: "canvas:1", selfPeerId: "sock_a", peers: [bob, alice] });

      const snap = room.getSnapshot();
      expect(snap.status).toBe("connected");
      expect(snap.selfPeerId).toBe("sock_a");
      expect(snap.self?.uid).toBe("usr_alice");
      expect(snap.others.map((p) => p.peerId)).toEqual(["sock_b"]);
      expect(snap.peers).toHaveLength(2);

      // Leading + trailing coalesced update(): rapid bursts flush first + final resting point.
      ws1.sent.length = 0;
      room.update({ cursor: { x: 1, y: 2 } });
      room.update({ cursor: { x: 3, y: 4 } });
      room.update({ cursor: { x: 9, y: 12 } });
      expect(ws1.sent).toEqual([
        { op: "presence_state", room: "canvas:1", state: { cursor: { x: 1, y: 2 } }, merge: true },
      ]);
      await vi.advanceTimersByTimeAsync(35);
      expect(ws1.sent).toEqual([
        { op: "presence_state", room: "canvas:1", state: { cursor: { x: 1, y: 2 } }, merge: true },
        { op: "presence_state", room: "canvas:1", state: { cursor: { x: 9, y: 12 } }, merge: true },
      ]);
      expect(room.getSnapshot().self?.state).toEqual({ cursor: { x: 9, y: 12 }, tool: "pen" });

      // Incoming remote state patch & ephemeral broadcast
      ws1.receive({
        op: "presence_peer_updated",
        room: "canvas:1",
        peerId: "sock_b",
        state: { cursor: { x: 42, y: 84 } },
        merge: true,
        updatedAt: 200,
      });
      expect(room.getSnapshot().others[0]?.state).toEqual({ cursor: { x: 42, y: 84 } });

      ws1.receive({
        op: "presence_event",
        room: "canvas:1",
        peerId: "sock_b",
        uid: "usr_bob",
        name: "Bob",
        event: "reaction",
        payload: { emoji: "🔥" },
        sentAt: 210,
      });
      expect(events).toEqual([{ event: "reaction", payload: { emoji: "🔥" }, name: "Bob" }]);
      expect(wildcardEvents).toEqual(["reaction"]);

      // Outbound broadcast
      ws1.sent.length = 0;
      room.broadcast("ping", { ok: true }, { includeSelf: true });
      expect(ws1.sent).toEqual([
        { op: "presence_broadcast", room: "canvas:1", event: "ping", payload: { ok: true }, includeSelf: true },
      ]);

      // Peer leaves
      ws1.receive({ op: "presence_peer_left", room: "canvas:1", peerId: "sock_b" });
      expect(room.getSnapshot().others).toEqual([]);

      // Disconnect triggers reconnect and re-joins with latest local state
      ws1.close();
      await vi.advanceTimersByTimeAsync(300);
      expect(FakeWebSocket.instances).toHaveLength(2);
      const ws2 = FakeWebSocket.instances[1]!;
      ws2.open();
      await vi.advanceTimersByTimeAsync(0);
      expect(ws2.sent).toEqual([
        { op: "auth", token: "tok_alice", sessionId: undefined },
        { op: "presence_join", room: "canvas:1", state: { cursor: { x: 9, y: 12 }, tool: "pen" } },
      ]);

      // Close leaves room and tears down idle socket
      ws2.sent.length = 0;
      unsub();
      room.close();
      expect(ws2.sent).toEqual([{ op: "presence_leave", room: "canvas:1" }]);
      expect(room.getSnapshot().status).toBe("closed");
      expect(ws2.readyState).toBe(FakeWebSocket.CLOSED);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects invalid room names synchronously", () => {
    const db = createClient({
      url: "https://api.example.test",
      orgId: "org_1",
      siteId: "site_1",
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
      cache: false,
    });
    expect(() => db.presence("   ")).toThrow(FlamingoError);
    expect(() => db.presence("room with spaces")).toThrow(FlamingoError);
    expect(() => db.presence("a".repeat(65))).toThrow(FlamingoError);
  });

  it("forwards agentName on auth frames and preserves server-verified agent attribution on peers and events", async () => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    try {
      const db = createClient({
        url: "https://api.example.test",
        orgId: "org_1",
        siteId: "site_1",
        getToken: () => "tok_ramon",
        agentName: "Claude",
        WebSocket: FakeWebSocket as unknown as typeof WebSocket,
        cache: false,
      });

      const room = db.presence("flamingo:shell", { initialState: { route: "/" } });
      const receivedEvents: Array<{ name: string; agent?: unknown; principalType?: string }> = [];
      room.onEvent("reaction", (msg) => {
        receivedEvents.push({ name: msg.name, agent: msg.agent, principalType: msg.principalType });
      });

      const ws = FakeWebSocket.instances[0]!;
      ws.open();
      await vi.advanceTimersByTimeAsync(0);

      expect(ws.sent[0]).toEqual({
        op: "auth",
        token: "tok_ramon",
        sessionId: undefined,
        agentName: "Claude",
      });

      const agentInfo = {
        id: "mcp_claude",
        name: "Claude",
        handle: "claude",
        kind: "coding" as const,
        controlledBy: { uid: "usr_ramon", name: "Ramon Nogueira" },
      };

      ws.receive({
        op: "presence_snapshot",
        room: "flamingo:shell",
        selfPeerId: "sock_agent",
        peers: [
          {
            peerId: "sock_agent",
            uid: "usr_ramon",
            name: "Claude",
            initials: "CL",
            principalType: "user",
            agent: agentInfo,
            joinedAt: 10,
            updatedAt: 10,
            state: { route: "/" },
          },
        ],
      });
      expect(room.getSnapshot().self?.agent).toEqual(agentInfo);

      ws.receive({
        op: "presence_event",
        room: "flamingo:shell",
        peerId: "sock_agent",
        uid: "usr_ramon",
        name: "Claude",
        principalType: "user",
        agent: agentInfo,
        event: "reaction",
        payload: { emoji: "👍" },
        sentAt: 20,
      });
      expect(receivedEvents).toEqual([
        { name: "Claude", agent: agentInfo, principalType: "user" },
      ]);

      room.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
