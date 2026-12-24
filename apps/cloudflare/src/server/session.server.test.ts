import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "@/env.ts";
import type { FlamingoSession } from "@/bouncer.ts";

const readSignInSessionMock = vi.fn();
const appendResponseHeaderMock = vi.fn();

vi.mock("@/sign-in/index.ts", () => ({
  readSignInSession: (...args: unknown[]) => readSignInSessionMock(...args),
  SignInSessionError: class SignInSessionError extends Error {
    setCookie: string[];
    constructor(cause: unknown, setCookie: string[]) {
      super(String(cause));
      this.setCookie = setCookie;
    }
  },
}));

vi.mock("@tanstack/react-start/server", () => ({
  appendResponseHeader: (...args: unknown[]) => appendResponseHeaderMock(...args),
}));

import { readServerFnSession, resolveServerFnAuth } from "./session.server.ts";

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
    readSignInSessionMock.mockReset();
    appendResponseHeaderMock.mockReset();
  });

  it("shares a single verification across concurrent and sequential calls for the same Request", async () => {
    let resolvePending!: (val: { session: FlamingoSession | null; setCookie: string[] }) => void;
    readSignInSessionMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );

    const req = new Request("https://app.example.com/settings/general");
    const first = readServerFnSession(req, env);
    const second = readServerFnSession(req, env);

    expect(readSignInSessionMock).toHaveBeenCalledTimes(1);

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
    expect(readSignInSessionMock).toHaveBeenCalledTimes(1);
    expect(appendResponseHeaderMock).toHaveBeenCalledTimes(1);
  });

  it("makes pages wait for a refresh only once the claims ran out, and lasting grants for any due one", async () => {
    readSignInSessionMock.mockResolvedValue({ session: null, setCookie: [] });
    const page = new Request("https://app.example.com/console");
    const approval = new Request("https://app.example.com/device");
    await readServerFnSession(page, env);
    await readServerFnSession(approval, env, true);
    expect(readSignInSessionMock).toHaveBeenNthCalledWith(1, page, env, { refresh: "if-expired" });
    expect(readSignInSessionMock).toHaveBeenNthCalledWith(2, approval, env, { refresh: true });
  });

  it("invokes readBouncerSession independently for distinct Request objects", async () => {
    const s1 = makeSession("usr_a");
    const s2 = makeSession("usr_b");
    readSignInSessionMock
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
    expect(readSignInSessionMock).toHaveBeenCalledTimes(2);
  });

  it("clears the cache entry if verification rejects so a later call can retry", async () => {
    const recovered = makeSession("usr_retry");
    readSignInSessionMock
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce({ session: recovered, setCookie: [] });

    const req = new Request("https://app.example.com/settings/teams");
    await expect(readServerFnSession(req, env)).rejects.toThrow("transient network error");

    const res = await readServerFnSession(req, env);
    expect(res).toBe(recovered);
    expect(readSignInSessionMock).toHaveBeenCalledTimes(2);
  });
});

describe("resolveServerFnAuth per-request deduplication", () => {
  function makeAuthEnv() {
    const getMemberContext = vi.fn(async () => ({
      id: "mem_org_test:usr_1",
      roles: ["admin"],
      siteGrants: ["*"],
      teams: [],
      isGuest: false,
    }));
    const memberTeams = vi.fn(async () => []);
    const env = {
      MEMBER_DO: { getByName: () => ({ getMemberContext }) },
      ORG_DO: { getByName: () => ({ memberTeams }) },
    } as unknown as Env;
    return { env, getMemberContext, memberTeams };
  }

  it("deduplicates concurrent and sequential calls for the same Request and session", async () => {
    const { env, getMemberContext, memberTeams } = makeAuthEnv();
    const gate = Promise.withResolvers<{
      id: string;
      roles: string[];
      siteGrants: string[];
      teams: [];
      isGuest: boolean;
    }>();
    getMemberContext.mockReturnValueOnce(gate.promise);

    const req = new Request("https://app.example.com/settings/general");
    const session = makeSession("usr_1");

    const p1 = resolveServerFnAuth(req, env, session);
    const p2 = resolveServerFnAuth(req, env, session);
    expect(getMemberContext).toHaveBeenCalledTimes(1);
    expect(memberTeams).toHaveBeenCalledTimes(1);

    gate.resolve({
      id: "mem_org_test:usr_1",
      roles: ["admin"],
      siteGrants: ["*"],
      teams: [],
      isGuest: false,
    });

    const [a1, a2] = await Promise.all([p1, p2]);
    expect(a1).toBe(a2);
    expect(a1.uid).toBe("usr_1");

    const a3 = await resolveServerFnAuth(req, env, session);
    expect(a3).toBe(a1);
    expect(getMemberContext).toHaveBeenCalledTimes(1);
    expect(memberTeams).toHaveBeenCalledTimes(1);
  });

  it("does not reuse cached auth across distinct Requests or different session identities", async () => {
    const { env, getMemberContext, memberTeams } = makeAuthEnv();
    const req1 = new Request("https://app.example.com/settings/teams");
    const req2 = new Request("https://app.example.com/settings/teams");

    await resolveServerFnAuth(req1, env, makeSession("usr_1"));
    await resolveServerFnAuth(req2, env, makeSession("usr_1"));
    expect(getMemberContext).toHaveBeenCalledTimes(2);
    expect(memberTeams).toHaveBeenCalledTimes(2);

    // Different userId on same Request bypasses mismatched cache entry
    await resolveServerFnAuth(req1, env, makeSession("usr_2"));
    expect(getMemberContext).toHaveBeenCalledTimes(3);
    expect(memberTeams).toHaveBeenCalledTimes(3);
  });

  it("clears the cache entry on rejection so subsequent calls retry", async () => {
    const { env, getMemberContext, memberTeams } = makeAuthEnv();
    getMemberContext.mockRejectedValueOnce(new Error("transient DO error"));

    const req = new Request("https://app.example.com/settings/appearance");
    const session = makeSession("usr_retry");

    await expect(resolveServerFnAuth(req, env, session)).rejects.toThrow("transient DO error");

    const recovered = await resolveServerFnAuth(req, env, session);
    expect(recovered.uid).toBe("usr_retry");
    expect(getMemberContext).toHaveBeenCalledTimes(2);
    expect(memberTeams).toHaveBeenCalledTimes(2);
  });
});
