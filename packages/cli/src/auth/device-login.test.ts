import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FlamingoError } from "@flamingo/protocol";
import { nativeTokenResolver } from "../auth.ts";
import { runCli } from "../cli.ts";
import { CredentialStore } from "./credential-store.ts";

const server = "https://flamingo.example.org";
const mcpUrl = `${server}/mcp`;

const failure = (oauthError: string, status: number, retryable: boolean) =>
  new FlamingoError(status === 429 ? "RATE_LIMITED" : "UNAUTHENTICATED", oauthError, {
    status,
    retryable,
    details: { oauthError },
  });

/** Flamingo's device login endpoints. Queue what polling answers in `polls` (tokens once it is empty). */
function fakeServer() {
  const state = {
    polls: [] as Array<FlamingoError | Error>,
    refreshError: null as FlamingoError | null,
    supported: true,
    requests: [] as Array<{ path: string } & Record<string, string>>,
  };
  let issued = 0;
  const tokens = () => {
    issued++;
    return Response.json({
      access_token: `flgo_${issued}`, refresh_token: `flgr_${issued}`, token_type: "Bearer", expires_in: 3600, scope: "data:read",
    });
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (path === "/.well-known/oauth-authorization-server") {
      return Response.json(state.supported ? { device_authorization_endpoint: `${server}/oauth/device_authorization` } : {});
    }
    const params = Object.fromEntries(new URLSearchParams(String(init?.body)));
    state.requests.push({ path, ...params });
    if (path === "/oauth/device_authorization") {
      const n = state.requests.filter((r) => r.path === path).length;
      return Response.json({
        device_code: `flgd_${n}`, user_code: "BCDF-GHJK", verification_uri: `${server}/device`,
        verification_uri_complete: `${server}/device?user_code=BCDF-GHJK`, expires_in: 900, interval: 0,
      });
    }
    if (path === "/oauth/revoke") return Response.json({});
    if (path !== "/oauth/token") throw new Error(`Unexpected request to ${path}`);
    const next = params.grant_type === "refresh_token" ? state.refreshError : state.polls.shift();
    if (next instanceof FlamingoError) return Response.json(next.toEnvelope(), { status: next.status });
    if (next) throw next;
    return tokens();
  };
  return { state, fetchImpl, sent: (path: string) => state.requests.filter((r) => r.path === path) };
}

describe("flamingo login --device", () => {
  let dir: string;
  let fake: ReturnType<typeof fakeServer>;
  let stdout: string[];
  let stderr: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "flamingo-device-"));
    fake = fakeServer();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const openUrl = vi.fn();
  const cli = (...argv: string[]) => {
    stdout = [];
    stderr = [];
    return runCli(argv, {
      fetch: fake.fetchImpl,
      io: {
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        openUrl,
        env: { FLAMINGO_CONFIG_DIR: dir, FLAMINGO_AGENT_NAME: "Remote Agent" },
        cwd: dir,
      },
    });
  };
  const login = (...flags: string[]) => cli("login", "--device", "--server", server, ...flags);
  const stored = () => new CredentialStore(dir).get(mcpUrl);

  it("shows a link and code, keeps polling through hiccups, and stores the sign-in", async () => {
    fake.state.polls = [failure("authorization_pending", 400, true), new TypeError("fetch failed")];
    expect(await login(), stderr.join("\n")).toBe(0);

    expect(stderr.join("\n")).toMatch(/\n  https:\/\/flamingo\.example\.org\/device\n[^]*\n  BCDF-GHJK\n/);
    expect(stderr.join("\n")).toContain(`${server}/device?user_code=BCDF-GHJK`);
    expect(stderr.join("\n")).toContain("Signed in to");
    expect(openUrl).not.toHaveBeenCalled();
    expect(fake.sent("/oauth/device_authorization")[0]).toMatchObject({
      client_id: "flamingo-cli",
      device_name: expect.stringMatching(/^Remote Agent on ./),
    });
    expect(fake.sent("/oauth/token")).toHaveLength(3);
    expect(await stored()).toEqual({ tokens: expect.objectContaining({ access_token: "flgo_1" }), deviceLogin: true });
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toEqual({ server });
  });

  it("--no-wait hands over the link at once, and the next run finishes that same login", async () => {
    expect(await login("--no-wait")).toBe(0);
    expect(JSON.parse(stdout.join("\n"))).toMatchObject({
      status: "pending",
      verificationUrl: `${server}/device`,
      verificationUrlComplete: `${server}/device?user_code=BCDF-GHJK`,
      userCode: "BCDF-GHJK",
      next: expect.stringContaining(`login --device --server ${server}`),
    });
    expect(fake.sent("/oauth/token")).toEqual([]);

    expect(await login()).toBe(0);
    expect(fake.sent("/oauth/device_authorization")).toHaveLength(1);
    expect(fake.sent("/oauth/token")[0]).toMatchObject({ device_code: "flgd_1" });
    expect((await stored()).tokens?.access_token).toBe("flgo_1");
  });

  it("keeps the previous sign-in when the user refuses, and starts over next time", async () => {
    const previous = { access_token: "old", token_type: "Bearer" };
    await new CredentialStore(dir).update(mcpUrl, () => ({ tokens: previous }));
    fake.state.polls = [failure("access_denied", 403, false)];
    expect(await login()).toBe(1);
    expect(await stored()).toEqual({ tokens: previous });

    expect(await login()).toBe(0);
    expect(fake.sent("/oauth/token").at(-1)).toMatchObject({ device_code: "flgd_2" });
  });

  it("refreshes with the Flamingo server, and says how to sign in again once that is refused", async () => {
    await login();
    const resolver = nativeTokenResolver({ mcpUrl, token: undefined, store: new CredentialStore(dir) });
    vi.stubGlobal("fetch", fake.fetchImpl);
    try {
      expect(await resolver({ refresh: true })).toBe("flgo_2");
      expect(fake.sent("/oauth/token").at(-1)).toMatchObject({ grant_type: "refresh_token", refresh_token: "flgr_1" });
      expect(await stored()).toMatchObject({ deviceLogin: true, tokens: { refresh_token: "flgr_2" } });

      fake.state.refreshError = failure("invalid_grant", 401, false);
      await expect(resolver({ refresh: true })).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
        hint: expect.stringContaining(`login --device --server ${server}`),
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("logout also signs the device out on the server", async () => {
    await login();
    expect(await cli("logout", "--server", server)).toBe(0);
    expect(fake.sent("/oauth/revoke")).toEqual([expect.objectContaining({ token: "flgr_1" })]);
    expect(await stored()).toEqual({});
  });

  it("explains servers without device login and options that do not go together", async () => {
    fake.state.supported = false;
    expect(await login()).toBe(1);
    expect(stderr.join("\n")).toContain("does not support device login");
    for (const flag of ["--temporary", "--connections", "--no-browser"]) {
      expect(await login(flag)).toBe(1);
      expect(stderr.join("\n")).toContain(`--device cannot be combined with ${flag}`);
    }
    expect(await cli("login", "--no-wait", "--server", server)).toBe(1);
    expect(stderr.join("\n")).toContain("--no-wait only works with --device");
  });
});
