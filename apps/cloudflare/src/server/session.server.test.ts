import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env.ts";
import type { FlamingoSession } from "@/bouncer.ts";

const readBouncerSessionMock = vi.fn();
const appendResponseHeaderMock = vi.fn();

vi.mock("@/bouncer.ts", () => ({
  readBouncerSession: (...args: unknown[]) => readBouncerSessionMock(...args),
}));

vi.mock("@tanstack/react-start/server", () => ({
  appendResponseHeader: (...args: unknown[]) => appendResponseHeaderMock(...args),
}));

import { readServerFnSession } from "./session.server.ts";

function makeSession(userId: string): FlamingoSession {
  return {
    userId,
    orgId: "org_test",
    bouncerSub: `sub_${userId}`,
    issuer: "https://auth.example.com",
    name: `User ${userId}`,
    username: userId,
    roles: ["admin"],
    permissions: [],
    bouncerOrgId: "b_org_1",
    orgName: "Test Org",
    appAdmin: false,
    sessionId: `sess_${userId}`,
    impersonating: null,
    temporary: false,
    temporaryExpiresAt: null,
  };
}

describe("readServerFnSession per-request deduplication", () => {
  const env = {} as Env;

  beforeEach(() => {
    readBouncerSessionMock.mockReset();
    appendResponseHeaderMock.mockReset();
  });

  it("shares a single verification across concurrent and sequential calls for the same Request", async () => {
    let resolvePending!: (val: { session: FlamingoSession | null; setCookie: string[] }) => void;
    readBouncerSessionMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );

    const req = new Request("https://app.example.com/settings/general");
    const first = readServerFnSession(req, env);
    const second = readServerFnSession(req, env);

    expect(readBouncerSessionMock).toHaveBeenCalledTimes(1);

    const expected = makeSession("usr_1");
    resolvePending({ session: expected, setCookie: ["bouncer_session=refreshed; Path=/"] });

    const [res1, res2] = await Promise.all([first, second]);
    expect(res1).toBe(expected);
    expect(res2).toBe(expected);
    expect(appendResponseHeaderMock).toHaveBeenCalledTimes(1);
    expect(appendResponseHeaderMock).toHaveBeenCalledWith("Set-Cookie", ["bouncer_session=refreshed; Path=/"]);

    // Subsequent sequential call on the exact same Request still reuses the cached promise
    const res3 = await readServerFnSession(req, env);
    expect(res3).toBe(expected);
    expect(readBouncerSessionMock).toHaveBeenCalledTimes(1);
    expect(appendResponseHeaderMock).toHaveBeenCalledTimes(1);
  });

  it("invokes readBouncerSession independently for distinct Request objects", async () => {
    const s1 = makeSession("usr_a");
    const s2 = makeSession("usr_b");
    readBouncerSessionMock
      .mockResolvedValueOnce({ session: s1, setCookie: [] })
      .mockResolvedValueOnce({ session: s2, setCookie: [] });

    const req1 = new Request("https://app.example.com/settings/general");
    const req2 = new Request("https://app.example.com/settings/general");

    const [res1, res2] = await Promise.all([
      readServerFnSession(req1, env),
      readServerFnSession(req2, env),
    ]);

    expect(res1).toBe(s1);
    expect(res2).toBe(s2);
    expect(readBouncerSessionMock).toHaveBeenCalledTimes(2);
  });

  it("clears the cache entry if verification rejects so a later call can retry", async () => {
    const recovered = makeSession("usr_retry");
    readBouncerSessionMock
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce({ session: recovered, setCookie: [] });

    const req = new Request("https://app.example.com/settings/teams");
    await expect(readServerFnSession(req, env)).rejects.toThrow("transient network error");

    const res = await readServerFnSession(req, env);
    expect(res).toBe(recovered);
    expect(readBouncerSessionMock).toHaveBeenCalledTimes(2);
  });
});
