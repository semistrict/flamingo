import { describe, expect, it } from "vitest";
import {
  buildInspectorSubscribeFrame,
  createInitialRealtimeState,
  reduceInspectorServerFrame,
  transitionOnConnectStart,
  transitionOnSocketClose,
  transitionOnSocketOpen,
} from "./use-inspector-realtime.ts";

describe("Inspector realtime state transitions (H2, M2, M3, L1)", () => {
  it("H2: transitions to live immediately on WebSocket open (even with 0 collections) and treats pong as liveness", () => {
    const initial = createInitialRealtimeState(12);
    expect(initial.status).toBe("connecting");

    const opened = transitionOnSocketOpen(initial);
    expect(opened.status).toBe("live");
    expect(opened.wasEverLive).toBe(true);
    expect(opened.reconnectCount).toBe(0);

    // After a close, a pong frame also signals liveness and bumps reconnectCount
    const closed = transitionOnSocketClose(opened).state;
    expect(closed.status).toBe("reconnecting");
    const afterPong = reduceInspectorServerFrame(closed, { op: "pong" });
    expect(afterPong.state.status).toBe("live");
    expect(afterPong.state.reconnectCount).toBe(1);
  });

  it("H2: surfaces op:error frames and forces close+reconnect on FORBIDDEN_SCOPE / UNAUTHENTICATED", () => {
    const live = transitionOnSocketOpen(createInitialRealtimeState(5));

    const genericErr = reduceInspectorServerFrame(live, {
      op: "error",
      subId: "insp_col",
      code: "PERMISSION_DENIED",
      message: "Rules denied access",
    });
    expect(genericErr.errorNotification).toEqual({
      subId: "insp_col",
      code: "PERMISSION_DENIED",
      message: "Rules denied access",
    });
    expect(genericErr.state.lastError).toEqual({
      subId: "insp_col",
      code: "PERMISSION_DENIED",
      message: "Rules denied access",
    });
    expect(genericErr.closeAndReconnect).toBeUndefined();

    for (const authCode of ["FORBIDDEN_SCOPE", "UNAUTHENTICATED"] as const) {
      const authErr = reduceInspectorServerFrame(live, {
        op: "error",
        code: authCode,
        message: "Session expired",
      });
      expect(authErr.errorNotification?.code).toBe(authCode);
      expect(authErr.state.status).toBe("reconnecting");
      expect(authErr.closeAndReconnect).toBeDefined();
    }
  });

  it("M2: handles op:overflow (resyncRequired: true) by incrementing resyncVersion and advancing liveSeq", () => {
    const live = transitionOnSocketOpen(createInitialRealtimeState(10));
    const afterOverflow = reduceInspectorServerFrame(live, {
      op: "overflow",
      subId: "insp_col",
      seq: 340,
      skipped: 330,
      reason: "rate_limit",
      code: "SUBSCRIPTION_OVERFLOW",
      message: "Rate limit exceeded",
      resyncRequired: true,
    });

    expect(afterOverflow.state.resyncVersion).toBe(1);
    expect(afterOverflow.state.liveSeq).toBe(340);
    expect(afterOverflow.state.status).toBe("live");
  });

  it("M3: includes afterSeq on insp_col subscribe and triggers resyncVersion on BACKLOG_EXPIRED / backlog_expired", () => {
    const frame = buildInspectorSubscribeFrame("tasks", 42);
    expect(frame).toMatchObject({
      op: "subscribe",
      subId: "insp_col",
      collection: "tasks",
      includeInitial: false,
      afterSeq: 42,
    });

    const live = transitionOnSocketOpen(createInitialRealtimeState(42));
    const afterUpper = reduceInspectorServerFrame(live, {
      op: "error",
      subId: "insp_col",
      code: "BACKLOG_EXPIRED",
      message: "Change log compacted",
    });
    expect(afterUpper.state.resyncVersion).toBe(1);

    const afterLower = reduceInspectorServerFrame(afterUpper.state, {
      op: "error",
      subId: "insp_col",
      code: "backlog_expired",
      message: "Change log compacted",
    });
    expect(afterLower.state.resyncVersion).toBe(2);
  });

  it("L1: keeps status as reconnecting on subsequent connect() attempts whenever wasEverLive is true", () => {
    // First ever connection starts as "connecting"
    const firstAttempt = transitionOnConnectStart(createInitialRealtimeState(0));
    expect(firstAttempt.status).toBe("connecting");

    // Once live, after disconnect and on retry connect(), NEVER flip back to "connecting"
    const live = transitionOnSocketOpen(firstAttempt);
    const closed = transitionOnSocketClose(live).state;
    expect(closed.status).toBe("reconnecting");

    const retryAttempt = transitionOnConnectStart(closed);
    expect(retryAttempt.status).toBe("reconnecting");

    // Second consecutive failure + retry still stays "reconnecting"
    const closedAgain = transitionOnSocketClose(retryAttempt).state;
    const secondRetry = transitionOnConnectStart(closedAgain);
    expect(secondRetry.status).toBe("reconnecting");
  });
});
