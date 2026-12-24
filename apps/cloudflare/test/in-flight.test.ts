import { createExecutionContext, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compilerModules, type CompileResult } from "@flamingo/code-compiler";
import { env } from "./env.ts";
import { APP_ORIGIN, fakeBouncer } from "./fake-bouncer.ts";
import { clearBouncerIdentityCaches } from "../src/bouncer/identity.ts";
import { handleCommandApiRequest } from "../src/command-api.ts";
import type { Env } from "../src/env.ts";
import { CODE_COMPATIBILITY_DATE } from "../src/code/worker-loader-runtime.ts";
import { InFlight } from "../src/in-flight.ts";
import IN_FLIGHT_SOURCE from "../src/in-flight.ts?raw";
import { handleMcpRequest } from "../src/mcp-handler.ts";

const never = () => new Promise<never>(() => {});

/**
 * Run `start` in a request of its own to the Worker, which then ends, whatever `start` left under
 * way: it runs where that request asks Bouncer about its token, and Bouncer then fails it.
 */
async function inRequestThatEnds(start: () => void | Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  const started = vi.fn(start);
  globalThis.fetch = (async () => {
    globalThis.fetch = original;
    await started();
    return Response.json({ error: "server_error" }, { status: 503 });
  }) as typeof fetch;
  try {
    const res = await SELF.fetch(`${APP_ORIGIN}/v1/commands/org_inspect`, {
      method: "POST",
      headers: { Authorization: `Bearer bat_${"e".repeat(43)}` },
      body: "{}",
    });
    await res.text();
  } finally {
    globalThis.fetch = original;
  }
  expect(started).toHaveBeenCalledTimes(1);
}

/**
 * `main` beside the TypeScript `module` in an isolate with the runtime's defaults. The test runner
 * turns off the one that matters here (`handle_cross_request_promise_resolution`) in the isolate
 * tests run in, where waiting on an ended request's promise hangs instead of throwing.
 */
async function inProductionIsolate(module: string, main: string): Promise<Fetcher> {
  const compiler = env.LOADER!.get("in-flight-test-compiler", async () => ({
    compatibilityDate: CODE_COMPATIBILITY_DATE,
    ...(await compilerModules()),
    globalOutbound: null,
  })).getEntrypoint() as unknown as { compile(source: string, options: { declarations: boolean }): Promise<CompileResult> };
  const compiled = await compiler.compile(module, { declarations: false });
  if (!compiled.ok) throw new Error("The module does not compile.");
  const { js } = compiled;
  return env.LOADER!.get(`in-flight-test-${crypto.randomUUID()}`, () => ({
    compatibilityDate: CODE_COMPATIBILITY_DATE,
    mainModule: "main.js",
    modules: { "main.js": main, "module.js": js },
    globalOutbound: null,
  })).getEntrypoint();
}

describe("InFlight", () => {
  it("shares a load among concurrent callers, and only while it is under way", async () => {
    const inFlight = new InFlight<number>();
    let loads = 0;
    const load = async () => ++loads;
    expect(await Promise.all([inFlight.run("a", load), inFlight.run("a", load), inFlight.run("b", load)])).toEqual([1, 1, 2]);
    expect(await inFlight.run("a", load)).toBe(3);
  });

  it("fails everyone who waited for a failed load, without loading again for each, and does not keep it", async () => {
    const inFlight = new InFlight<string>();
    const load = vi.fn(async (): Promise<string> => {
      throw new Error("upstream 503");
    });
    const results = await Promise.allSettled([inFlight.run("a", load), inFlight.run("a", load)]);
    expect(results.map((r) => r.status === "rejected" && r.reason.message)).toEqual(["upstream 503", "upstream 503"]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await inFlight.run("a", async () => "recovered")).toBe("recovered");
  });

  it("replaces a load whose request ended, once for all who wait", async () => {
    const worker = await inProductionIsolate(IN_FLIGHT_SOURCE, `
      import { InFlight } from "./module.js";
      const never = () => new Promise(() => {});
      const inFlight = new InFlight();
      let bare;
      let loads = 0;
      export default {
        async fetch(request) {
          if (new URL(request.url).pathname === "/ends") {
            bare = never();
            void inFlight.run("a", never);
            return new Response("ended");
          }
          const load = async () => {
            const n = ++loads;
            await new Promise((done) => setTimeout(done, 20));
            return "load " + n;
          };
          return Response.json({
            bare: await bare.catch(String),
            shared: await Promise.all([inFlight.run("a", load), inFlight.run("a", load), inFlight.run("a", load)]),
          });
        },
      };`);
    await (await worker.fetch("https://isolate.test/ends")).text();
    expect(await (await worker.fetch("https://isolate.test/waits")).json()).toEqual({
      // What the runtime does to a promise other requests merely await.
      bare: expect.stringContaining("created by a request that has since ended"),
      shared: ["load 1", "load 1", "load 1"],
    });
  });
});

describe("checking a credential", () => {
  // A day on, and an hour more with each test: later than any app token that another test, its own
  // clock ahead by hours, left in the SDK's cache lives. The SDK has no way to clear that cache.
  let now = Date.now() + 24 * 60 * 60_000;
  let restore: () => void;
  /** Answers Bouncer's token endpoint in place of the fake, while set. */
  let tokenEndpoint: (() => Promise<Response>) | null;

  beforeEach(() => {
    fakeBouncer.reset();
    const uninstall = fakeBouncer.install();
    const bouncerFetch = globalThis.fetch;
    tokenEndpoint = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return tokenEndpoint && new URL(request.url).pathname === "/oauth/token" ? tokenEndpoint() : bouncerFetch(request);
    }) as typeof fetch;
    now += 60 * 60_000;
    vi.useFakeTimers({ toFake: ["Date"], now });
    restore = () => {
      vi.useRealTimers();
      uninstall();
    };
  });
  afterEach(() => {
    restore();
    clearBouncerIdentityCaches();
  });

  const accessToken = () =>
    fakeBouncer.issueOpaqueAccessToken({
      sub: `usr_${crypto.randomUUID()}`,
      client_id: "cli_in_flight",
      org_id: `org_${crypto.randomUUID()}`,
      org_name: "In flight",
      role: "admin",
      roles: ["admin"],
      scope: "openid org:read data:read",
    });
  const orgInspect = async (token: string): Promise<Response> => {
    const url = new URL(`${APP_ORIGIN}/v1/commands/org_inspect`);
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    return (await handleCommandApiRequest(new Request(url, { method: "POST", headers, body: "{}" }), env as Env, url))!;
  };
  const mcp = (token: string): Promise<Response> =>
    handleMcpRequest(
      new Request(`${APP_ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "{}" }),
      env as Env,
      createExecutionContext(),
    );

  it("works while another request's sign-in lookup died with it", async () => {
    const token = accessToken();
    const asked = vi.fn(never);
    tokenEndpoint = asked;
    await inRequestThatEnds(async () => {
      void orgInspect(token);
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    });
    tokenEndpoint = null;
    const res = await orgInspect(token);
    expect([res.status, await res.text()]).toEqual([200, expect.stringContaining("In flight")]);
  });

  it("never blames the credential when checking it failed", async () => {
    const token = accessToken();
    tokenEndpoint = async () => Response.json({ error: "server_error" }, { status: 503 });
    for (const res of [await orgInspect(token), await mcp(token)]) {
      expect([res.status, res.headers.get("WWW-Authenticate")]).toEqual([502, null]);
      expect(await res.json()).toMatchObject({ error: { code: "UPSTREAM_UNAVAILABLE", retryable: true } });
    }
    tokenEndpoint = async () => {
      throw new Error("socket closed");
    };
    for (const res of [await orgInspect(token), await mcp(token)]) {
      expect([res.status, res.headers.get("WWW-Authenticate")]).toEqual([500, null]);
      expect(await res.json()).toMatchObject({ error: { code: "INTERNAL_ERROR", retryable: true } });
    }
    tokenEndpoint = null;
    const refused = await mcp("bat_" + "x".repeat(43));
    expect([refused.status, refused.headers.get("WWW-Authenticate")]).toEqual([401, expect.stringContaining("resource_metadata")]);
  });
});
