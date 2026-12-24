import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MINUTE = 60_000;

describe("keepSessionFresh", () => {
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const show = (state: "visible" | "hidden") => {
    page.visibilityState = state;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
  let refresh: typeof import("../src/lib/session-refresh.ts");

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("document", page);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockClear();
    page.visibilityState = "visible";
    vi.resetModules();
    refresh = await import("../src/lib/session-refresh.ts");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("renews once the page shows, then when it is looked at again after five minutes, until stopped", () => {
    const stop = refresh.keepSessionFresh();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith("/auth/session", expect.objectContaining({ keepalive: true }));

    show("hidden");
    show("visible");
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.setSystemTime(Date.now() + 5 * MINUTE);
    show("hidden");
    expect(fetchMock).toHaveBeenCalledOnce();
    show("visible");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    stop();
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    show("visible");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("tells when no refresh is under way, also after one that failed", async () => {
    const answer = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(answer.promise);
    const stop = refresh.keepSessionFresh();
    let settled = false;
    const waiting = refresh.sessionRefreshSettled().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    answer.reject(new TypeError("offline"));
    await waiting;
    stop();
  });
});
