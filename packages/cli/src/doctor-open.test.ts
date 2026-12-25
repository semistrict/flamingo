import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { FLAMINGO_MCP_SCOPES, INSPECTOR_TABS, type SiteSummary } from "@flamingo/protocol";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { CredentialStore } from "./auth/credential-store.ts";
import { runCli } from "./cli.ts";
import { searchCliCommands, WORKFLOW_COMMANDS, type DoctorReport } from "./commands/workflows.ts";
import { sanitizeServerUrlForDisplay, SERVER_PROBE_TIMEOUT_MS } from "./commands/workflows/doctor.ts";

const SERVER_URL = "http://127.0.0.1:8787";
const MCP_URL = `${SERVER_URL}/mcp`;

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-doc-open-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-doc-open-work-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
});

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig_secret_part`;
}

function makeSummary(overrides: {
  id?: string;
  name?: string;
  slug?: string;
  siteUrl?: string | null;
} = {}): SiteSummary & { siteUrl?: string | null } {
  const id = overrides.id ?? "site_1";
  const name = overrides.name ?? "My App";
  return {
    site: {
      id,
      orgId: "org_team",
      name,
      ownerId: "user_1",
      folderId: null,
      folderName: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      rulesVersion: 1,
      isTemplate: false,
      ...(overrides.slug !== undefined ? { slug: overrides.slug } : {}),
      ...(overrides.siteUrl !== undefined ? { siteUrl: overrides.siteUrl } : {}),
    },
    totalRecords: 0,
    collections: [],
    pages: [],
    apis: [],
    assets: { count: 0, totalBytes: 0 },
    ...(overrides.siteUrl !== undefined ? { siteUrl: overrides.siteUrl } : {}),
  };
}

async function seedCredentials(
  mcpUrl: string,
  creds: Parameters<CredentialStore["update"]>[1] extends (c: infer C) => infer _ ? C : never,
  profile = "default",
) {
  const store = new CredentialStore(configDir, profile);
  await store.update(mcpUrl, () => creds);
}

async function runTestCli(
  argv: string[],
  opts: {
    backend?: Partial<FlamingoBackend>;
    scopes?: string[];
    env?: Record<string, string | undefined>;
    fetch?: typeof globalThis.fetch;
    openUrl?: (url: string) => void;
    failOnConnect?: boolean;
  } = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const transport = vi.fn(async () => {
    if (opts.failOnConnect) {
      throw new Error("Transport should not have been called");
    }
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createFlamingoMcpServer({
      backend: stubBackend(opts.backend ?? {}),
      auth: testAuth(opts.scopes ?? [...FLAMINGO_MCP_SCOPES]),
    }).connect(serverSide);
    return clientSide;
  });

  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      openUrl: opts.openUrl,
      env: {
        FLAMINGO_CONFIG_DIR: configDir,
        FLAMINGO_URL: SERVER_URL,
        ...opts.env,
      },
      cwd: workDir,
    },
    transport,
    fetch: opts.fetch,
  });

  return {
    code,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    transport,
  };
}

describe("flamingo doctor", () => {
  it("runs offline with valid config, warns on missing auth, skips server/db, and exits 0", async () => {
    const fetchSpy = vi.fn();
    const res = await runTestCli(["doctor", "--offline"], {
      fetch: fetchSpy as unknown as typeof globalThis.fetch,
      failOnConnect: true,
    });

    expect(res.code).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.transport).not.toHaveBeenCalled();

    const report = JSON.parse(res.stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    expect(report.summary).toEqual({ pass: 5, warn: 1, fail: 0 });

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get("config")?.status).toBe("pass");
    expect(byId.get("config")?.details?.server).toEqual({ value: SERVER_URL, source: "env" });
    expect(byId.get("auth")?.status).toBe("warn");
    expect(byId.get("auth")?.hint).toContain("npx @semistrict/flamingo login");
    expect(byId.get("project")?.status).toBe("pass");
    expect(byId.get("project")?.details?.skipped).toBe(true);
    expect(byId.get("server")?.details?.skipped).toBe(true);
    expect(byId.get("site")?.details?.skipped).toBe(true);
  });

  it("reports missing server URL cleanly in offline doctor without crashing", async () => {
    const res = await runTestCli(["doctor", "--offline"], {
      env: { FLAMINGO_URL: undefined },
      failOnConnect: true,
    });
    expect(res.code).toBe(1);
    const report = JSON.parse(res.stdout) as DoctorReport;
    expect(report.ok).toBe(false);
    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get("config")?.status).toBe("fail");
    expect(byId.get("config")?.message).toContain("No server URL configured");
    expect(byId.get("config")?.hint).toContain("npx @semistrict/flamingo login --server");
    expect(byId.get("auth")?.status).toBe("warn");
  });

  it("validates a local flamingo.jsonc project offline and fails with exit 1 when invalid", async () => {
    // Valid project in subdir
    const goodDir = join(workDir, "good-app");
    const badDir = join(workDir, "bad-app");
    await writeFile(
      join(workDir, "flamingo.jsonc"),
      JSON.stringify({ name: "Root App" }),
      "utf8",
    );
    const okRes = await runTestCli(["doctor", "--offline"], { failOnConnect: true });
    expect(okRes.code).toBe(0);
    const okReport = JSON.parse(okRes.stdout) as DoctorReport;
    expect(okReport.checks.find((c) => c.id === "project")?.status).toBe("pass");

    // Missing manifest when --dir is explicit fails
    const missingRes = await runTestCli(["doctor", "--offline", "--dir", goodDir], {
      failOnConnect: true,
    });
    expect(missingRes.code).toBe(1);
    const missingReport = JSON.parse(missingRes.stdout) as DoctorReport;
    expect(missingReport.ok).toBe(false);
    expect(missingReport.checks.find((c) => c.id === "project")?.status).toBe("fail");

    // Invalid manifest fails with exit 1 and validation details
    const { mkdir } = await import("node:fs/promises");
    await mkdir(badDir, { recursive: true });
    await writeFile(join(badDir, "flamingo.jsonc"), "{ not valid jsonc", "utf8");
    const badRes = await runTestCli(["doctor", "--offline", "--dir", badDir], {
      failOnConnect: true,
    });
    expect(badRes.code).toBe(1);
    const badReport = JSON.parse(badRes.stdout) as DoctorReport;
    expect(badReport.ok).toBe(false);
    expect(badReport.summary.fail).toBe(1);
    expect(badReport.checks.find((c) => c.id === "project")?.status).toBe("fail");
  });

  it("warns on expired or incomplete credentials and never leaks token secrets", async () => {
    const secretToken = "flgo_super_secret_token_value_9999";
    await seedCredentials(MCP_URL, {
      tokens: {
        access_token: secretToken,
        token_type: "Bearer",
        refresh_token: "rt_super_secret_refresh_value_8888",
        scope: "org:read",
      },
      temporary: {
        claimUrl: "https://auth.example.com/claim/abc",
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        issuer: "https://auth.example.com",
        clientId: "cli_1",
      },
    });

    const expiredRes = await runTestCli(["doctor", "--offline"], { failOnConnect: true });
    expect(expiredRes.code).toBe(0);
    expect(expiredRes.stdout).not.toContain(secretToken);
    expect(expiredRes.stdout).not.toContain("rt_super_secret_refresh_value_8888");
    const expiredReport = JSON.parse(expiredRes.stdout) as DoctorReport;
    const authCheck = expiredReport.checks.find((c) => c.id === "auth");
    expect(authCheck?.status).toBe("warn");
    expect(authCheck?.details?.expired).toBe(true);
    expect(authCheck?.hint).toContain("npx @semistrict/flamingo login");

    // Env JWT with missing scopes also warns and never leaks raw token
    const partialJwt = makeJwt({
      scope: "org:read data:read",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const envRes = await runTestCli(["doctor", "--offline"], {
      env: { FLAMINGO_TOKEN: partialJwt },
      failOnConnect: true,
    });
    expect(envRes.code).toBe(0);
    expect(envRes.stdout).not.toContain(partialJwt);
    expect(envRes.stdout).not.toContain("sig_secret_part");
    const envReport = JSON.parse(envRes.stdout) as DoctorReport;
    const envAuth = envReport.checks.find((c) => c.id === "auth");
    expect(envAuth?.status).toBe("warn");
    expect(envAuth?.details?.source).toBe("env");
    expect(envAuth?.details?.missingScopes).toContain("site:manage");
    expect(envAuth?.hint).toContain("npx @semistrict/flamingo login");

    // Opaque env token passes without leaking
    const opaqueSecret = "opaque_bearer_do_not_leak_12345";
    const opaqueRes = await runTestCli(["doctor", "--offline"], {
      env: { FLAMINGO_TOKEN: opaqueSecret },
      failOnConnect: true,
    });
    expect(opaqueRes.code).toBe(0);
    expect(opaqueRes.stdout).not.toContain(opaqueSecret);
    const opaqueReport = JSON.parse(opaqueRes.stdout) as DoctorReport;
    expect(opaqueReport.checks.find((c) => c.id === "auth")?.status).toBe("pass");
  });

  it("checks server reachability and default database summary online", async () => {
    await seedCredentials(MCP_URL, {
      tokens: {
        access_token: "stored_tok_never_print",
        token_type: "Bearer",
        scope: FLAMINGO_MCP_SCOPES.join(" "),
      },
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect([`${SERVER_URL}/llms.txt`, "https://registry.npmjs.org/@semistrict%2fflamingo/latest"]).toContain(String(input));
      return new Response("# Flamingo\n", { status: 200 });
    });

    const summaryMock = vi.fn(async (_auth, input: { siteId: string }) => {
      expect(input.siteId).toBe("site_app");
      return makeSummary({
        id: "site_app",
        name: "Ops Hub",
        slug: "ops-hub",
        siteUrl: `${SERVER_URL}/s/team/ops-hub/`,
      });
    });

    const res = await runTestCli(["doctor", "--site", "site_app"], {
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      backend: { siteSummary: summaryMock },
    });

    expect(res.code).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(summaryMock).toHaveBeenCalledTimes(1);
    expect(res.stdout).not.toContain("stored_tok_never_print");

    const report = JSON.parse(res.stdout) as DoctorReport;
    expect(report.ok).toBe(true);
    expect(report.summary).toEqual({ pass: 6, warn: 0, fail: 0 });
    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get("server")?.status).toBe("pass");
    expect(typeof byId.get("server")?.details?.latencyMs).toBe("number");
    expect(byId.get("site")?.status).toBe("pass");
    expect(byId.get("site")?.details).toEqual({
      siteId: "site_app",
      name: "Ops Hub",
      slug: "ops-hub",
      siteUrl: `${SERVER_URL}/s/team/ops-hub/`,
    });
  });

  it("fails with exit 1 and skips database check when server is unreachable", async () => {
    await seedCredentials(MCP_URL, {
      tokens: {
        access_token: "stored_tok",
        token_type: "Bearer",
        scope: FLAMINGO_MCP_SCOPES.join(" "),
      },
    });
    const fetchMock = vi.fn(async () => new Response("Service Unavailable", { status: 503 }));

    const res = await runTestCli(["doctor", "--site", "site_app"], {
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      failOnConnect: true,
    });

    expect(res.code).toBe(1);
    expect(res.transport).not.toHaveBeenCalled();
    const report = JSON.parse(res.stdout) as DoctorReport;
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.id === "server")?.status).toBe("fail");
    expect(report.checks.find((c) => c.id === "site")?.details?.skipped).toBe(true);
  });

  it("reports pass when an expired OAuth access token has a non-empty refresh token (L1)", async () => {
    const expiredJwt = makeJwt({
      scope: FLAMINGO_MCP_SCOPES.join(" "),
      exp: Math.floor(Date.now() / 1000) - 300,
    });
    const refreshSecret = "rt_refreshable_secret_value_7777";
    await seedCredentials(MCP_URL, {
      tokens: {
        access_token: expiredJwt,
        token_type: "Bearer",
        refresh_token: refreshSecret,
        scope: FLAMINGO_MCP_SCOPES.join(" "),
      },
    });

    const passRes = await runTestCli(["doctor", "--offline"], { failOnConnect: true });
    expect(passRes.code).toBe(0);
    expect(passRes.stdout).not.toContain(expiredJwt);
    expect(passRes.stdout).not.toContain(refreshSecret);
    const passReport = JSON.parse(passRes.stdout) as DoctorReport;
    const passAuth = passReport.checks.find((c) => c.id === "auth");
    expect(passAuth?.status).toBe("pass");
    expect(passAuth?.details?.expired).toBe(true);
    expect(passAuth?.details?.hasRefreshToken).toBe(true);
    expect(passAuth?.message.toLowerCase()).toContain("refresh token");

    // Empty/whitespace refresh token still warns as expired
    await seedCredentials(MCP_URL, {
      tokens: {
        access_token: expiredJwt,
        token_type: "Bearer",
        refresh_token: "   ",
        scope: FLAMINGO_MCP_SCOPES.join(" "),
      },
    });

    const warnRes = await runTestCli(["doctor", "--offline"], { failOnConnect: true });
    expect(warnRes.code).toBe(0);
    const warnReport = JSON.parse(warnRes.stdout) as DoctorReport;
    const warnAuth = warnReport.checks.find((c) => c.id === "auth");
    expect(warnAuth?.status).toBe("warn");
    expect(warnAuth?.details?.expired).toBe(true);
    expect(warnAuth?.hint).toContain("npx @semistrict/flamingo login");
  });

  it("redacts username and password from server URLs in doctor output (L2)", async () => {
    expect(sanitizeServerUrlForDisplay("https://alice:top_secret_pw@flamingo.example.com")).toBe(
      "https://flamingo.example.com/",
    );
    expect(sanitizeServerUrlForDisplay("https://:only_pw@flamingo.example.com/api")).toBe(
      "https://flamingo.example.com/api",
    );
    expect(sanitizeServerUrlForDisplay("https://only_user@flamingo.example.com/api")).toBe(
      "https://flamingo.example.com/api",
    );
    expect(sanitizeServerUrlForDisplay("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(sanitizeServerUrlForDisplay("not-a-url")).toBe("not-a-url");

    const credServerUrl = "https://alice:top_secret_pass_42@flamingo.example.com";
    const offlineRes = await runTestCli(["doctor", "--offline"], {
      env: { FLAMINGO_URL: credServerUrl },
      failOnConnect: true,
    });
    expect(offlineRes.code).toBe(0);
    expect(offlineRes.stdout).not.toContain("alice");
    expect(offlineRes.stdout).not.toContain("top_secret_pass_42");
    const offlineReport = JSON.parse(offlineRes.stdout) as DoctorReport;
    const configCheck = offlineReport.checks.find((c) => c.id === "config");
    const authCheck = offlineReport.checks.find((c) => c.id === "auth");
    expect(configCheck?.details?.server).toEqual({
      value: "https://flamingo.example.com/",
      source: "env",
    });
    expect(configCheck?.message).toContain("https://flamingo.example.com/");
    expect(authCheck?.message).toContain("https://flamingo.example.com/");

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      throw new Error(`connect failed for ${String(input)}`);
    });
    const onlineRes = await runTestCli(["doctor"], {
      env: { FLAMINGO_URL: credServerUrl },
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      failOnConnect: true,
    });
    expect(onlineRes.code).toBe(1);
    expect(onlineRes.stdout).not.toContain("alice");
    expect(onlineRes.stdout).not.toContain("top_secret_pass_42");
    const onlineReport = JSON.parse(onlineRes.stdout) as DoctorReport;
    const serverCheck = onlineReport.checks.find((c) => c.id === "server");
    expect(serverCheck?.status).toBe("fail");
    expect(serverCheck?.details?.url).toBe("https://flamingo.example.com/llms.txt");
    expect(serverCheck?.message).toContain("https://flamingo.example.com/llms.txt");
  });

  it("fails the database check cleanly when MCP connect/inspect stalls past the timeout (M4)", async () => {
    await seedCredentials(MCP_URL, {
      tokens: {
        access_token: "stored_tok",
        token_type: "Bearer",
        scope: FLAMINGO_MCP_SCOPES.join(" "),
      },
    });
    const fetchMock = vi.fn(async () => new Response("# Flamingo\n", { status: 200 }));

    let signalTransportStarted!: () => void;
    const transportStarted = new Promise<void>((resolve) => {
      signalTransportStarted = resolve;
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const hangingTransport = vi.fn(
      () =>
        new Promise<InMemoryTransport>(() => {
          signalTransportStarted();
        }),
    );

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const cliPromise = runCli(["doctor", "--site", "site_app"], {
        io: {
          stdout: (m) => stdout.push(m),
          stderr: (m) => stderr.push(m),
          env: {
            FLAMINGO_CONFIG_DIR: configDir,
            FLAMINGO_URL: SERVER_URL,
          },
          cwd: workDir,
        },
        transport: hangingTransport,
        fetch: fetchMock as unknown as typeof globalThis.fetch,
      });

      await transportStarted;
      await vi.advanceTimersByTimeAsync(SERVER_PROBE_TIMEOUT_MS + 1);
      const code = await cliPromise;

      expect(code).toBe(1);
      expect(hangingTransport).toHaveBeenCalledTimes(1);
      const report = JSON.parse(stdout.join("\n")) as DoctorReport;
      expect(report.ok).toBe(false);
      const dbCheck = report.checks.find((c) => c.id === "site");
      expect(dbCheck?.status).toBe("fail");
      expect(dbCheck?.details?.timedOut).toBe(true);
      expect(dbCheck?.details?.timeoutMs).toBe(SERVER_PROBE_TIMEOUT_MS);
      expect(dbCheck?.message).toContain("timed out");
      expect(dbCheck?.hint).toContain("stalled");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("flamingo open", () => {
  it("prints canonical siteUrl with appended route, query, and hash without opening browser", async () => {
    const openUrl = vi.fn();
    const res = await runTestCli(["open", "/issues/42?tab=comments#c3", "--site", "site_app", "--print"], {
      openUrl,
      backend: {
        siteSummary: async () =>
          makeSummary({
            id: "site_app",
            name: "Ops Hub",
            slug: "ops-hub",
            siteUrl: `${SERVER_URL}/s/team/ops-hub/`,
          }),
      },
    });

    expect(res.code).toBe(0);
    expect(openUrl).not.toHaveBeenCalled();
    expect(JSON.parse(res.stdout)).toEqual({
      url: `${SERVER_URL}/s/team/ops-hub/issues/42?tab=comments#c3`,
      siteId: "site_app",
      target: "site",
      opened: false,
    });
  });

  it("falls back to /sites/<orgId>/<siteId>/ when site_inspect omits siteUrl", async () => {
    const res = await runTestCli(["open", "--site", "site_app", "--org", "org_team", "--print"], {
      backend: {
        siteSummary: async () => makeSummary({ id: "site_app", name: "Ops Hub" }),
      },
    });

    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({
      url: `${SERVER_URL}/sites/org_team/site_app/`,
      siteId: "site_app",
      target: "site",
      opened: false,
    });
  });

  it("opens the live hosted site via ctx.io.openUrl when --print is omitted", async () => {
    const openUrl = vi.fn();
    const res = await runTestCli(["open", "/about", "--site", "site_app"], {
      openUrl,
      backend: {
        siteSummary: async () =>
          makeSummary({
            id: "site_app",
            siteUrl: `${SERVER_URL}/s/team/ops-hub/`,
          }),
      },
    });

    expect(res.code).toBe(0);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(`${SERVER_URL}/s/team/ops-hub/about`);
    expect(JSON.parse(res.stdout)).toEqual({
      url: `${SERVER_URL}/s/team/ops-hub/about`,
      siteId: "site_app",
      target: "site",
      opened: true,
    });
  });

  it("rejects external origins, protocol-relative URLs, backslashes, traversal, and cross-origin siteUrl", async () => {
    const openUrl = vi.fn();
    const backend: Partial<FlamingoBackend> = {
      siteSummary: async () =>
        makeSummary({
          id: "site_app",
          siteUrl: `${SERVER_URL}/s/team/ops-hub/`,
        }),
    };

    for (const badRoute of [
      "https://evil.com",
      "https://evil.com/phish",
      "//evil.com/path",
      "javascript:alert(1)",
      "/../../admin",
      "/a/../b",
      "/%2e%2e/admin",
      "\\evil",
    ]) {
      const res = await runTestCli(["open", badRoute, "--site", "site_app"], { openUrl, backend });
      expect(res.code, `expected failure for route ${badRoute}`).toBe(1);
    }

    const crossOriginRes = await runTestCli(["open", "--site", "site_app"], {
      openUrl,
      backend: {
        siteSummary: async () =>
          makeSummary({
            id: "site_app",
            siteUrl: "https://evil.example.com/s/team/ops-hub/",
          }),
      },
    });
    expect(crossOriginRes.code).toBe(1);
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("allows org subdomain canonical siteUrl with safe route and rejects lookalike/external/unsafe URLs (H1)", async () => {
    const prodServerUrl = "https://flamingo.semistrict.com";
    const openUrl = vi.fn();

    const okRes = await runTestCli(["open", "/issues/42?tab=open", "--site", "site_repo"], {
      env: { FLAMINGO_URL: prodServerUrl },
      openUrl,
      backend: {
        siteSummary: async () =>
          makeSummary({
            id: "site_repo",
            name: "Repo Pulse",
            slug: "repo-pulse",
            siteUrl: "https://acme.flamingo.semistrict.com/repo-pulse/",
          }),
      },
    });
    expect(okRes.code).toBe(0);
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(
      "https://acme.flamingo.semistrict.com/repo-pulse/issues/42?tab=open",
    );
    expect(JSON.parse(okRes.stdout)).toEqual({
      url: "https://acme.flamingo.semistrict.com/repo-pulse/issues/42?tab=open",
      siteId: "site_repo",
      target: "site",
      opened: true,
    });

    openUrl.mockClear();

    for (const badSiteUrl of [
      "https://evilflamingo.semistrict.com/repo-pulse/",
      "https://evil.example/repo-pulse/",
      "https://sub.acme.flamingo.semistrict.com/repo-pulse/",
      "https://user:pass@acme.flamingo.semistrict.com/repo-pulse/",
      "http://acme.flamingo.semistrict.com/repo-pulse/",
      "https://acme.flamingo.semistrict.com:8443/repo-pulse/",
      "file:///etc/passwd",
      "javascript:alert(1)",
    ]) {
      const badRes = await runTestCli(["open", "--site", "site_repo"], {
        env: { FLAMINGO_URL: prodServerUrl },
        openUrl,
        backend: {
          siteSummary: async () =>
            makeSummary({
              id: "site_repo",
              siteUrl: badSiteUrl,
            }),
        },
      });
      expect(badRes.code, `expected rejection for siteUrl ${badSiteUrl}`).toBe(1);
    }

    // Route traversal and external origins stay blocked on valid org subdomains
    for (const badRoute of ["https://evil.example/x", "/%2e%2e/admin", "/../admin", "\\evil"]) {
      const badRes = await runTestCli(["open", badRoute, "--site", "site_repo"], {
        env: { FLAMINGO_URL: prodServerUrl },
        openUrl,
        backend: {
          siteSummary: async () =>
            makeSummary({
              id: "site_repo",
              siteUrl: "https://acme.flamingo.semistrict.com/repo-pulse/",
            }),
        },
      });
      expect(badRes.code, `expected rejection for route ${badRoute}`).toBe(1);
    }

    expect(openUrl).not.toHaveBeenCalled();
  });

  it("builds Console Inspector URLs with --console and validated --tab", async () => {
    const withTab = await runTestCli(
      ["open", "--console", "--tab", "comments", "--site", "site_app", "--print"],
      { failOnConnect: true },
    );
    expect(withTab.code).toBe(0);
    expect(JSON.parse(withTab.stdout)).toEqual({
      url: `${SERVER_URL}/console/sites/site_app/comments`,
      siteId: "site_app",
      target: "console",
      opened: false,
    });

    // --tab implies --console
    const implied = await runTestCli(["open", "--tab", "logs", "--site", "site_app", "--print"], {
      failOnConnect: true,
    });
    expect(implied.code).toBe(0);
    expect(JSON.parse(implied.stdout)).toEqual({
      url: `${SERVER_URL}/console/sites/site_app/logs`,
      siteId: "site_app",
      target: "console",
      opened: false,
    });

    // Base Inspector without --tab
    const base = await runTestCli(["open", "--console", "--site", "site_app", "--print"], {
      failOnConnect: true,
    });
    expect(base.code).toBe(0);
    expect(JSON.parse(base.stdout)).toEqual({
      url: `${SERVER_URL}/console/sites/site_app`,
      siteId: "site_app",
      target: "console",
      opened: false,
    });

    // Invalid tab fails cleanly with valid tab list
    const invalid = await runTestCli(
      ["open", "--console", "--tab", "nonexistent", "--site", "site_app", "--print"],
      { failOnConnect: true },
    );
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain(INSPECTOR_TABS.join(", "));

    // Combining --console with positional route fails
    const combined = await runTestCli(["open", "/about", "--console", "--site", "site_app", "--print"], {
      failOnConnect: true,
    });
    expect(combined.code).toBe(1);
  });
});

describe("search intent synonyms for doctor & open", () => {
  it("surfaces doctor and open for natural synonym queries", () => {
    expect(searchCliCommands("diagnose", WORKFLOW_COMMANDS).map((r) => r.command)).toContain("doctor");
    expect(searchCliCommands("health", WORKFLOW_COMMANDS).map((r) => r.command)).toContain("doctor");
    expect(searchCliCommands("launch", WORKFLOW_COMMANDS).map((r) => r.command)).toContain("open");
    expect(searchCliCommands("browser", WORKFLOW_COMMANDS).map((r) => r.command)).toContain("open");
  });
});
