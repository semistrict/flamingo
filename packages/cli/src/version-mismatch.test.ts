import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import {
  assertSupportedCli,
  CLI_VERSION_HEADER,
  type FlamingoError,
  type FlamingoErrorEnvelope,
  type OrgOverview,
} from "@flamingo/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { runCli, type RunCliOptions } from "./cli.ts";

const SERVER = "https://flamingo.test";
let configDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-version-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(configDir, { recursive: true, force: true });
});

async function run(argv: string[], options: Pick<RunCliOptions, "transport" | "fetch"> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: SERVER, FLAMINGO_TOKEN: "tok", FLAMINGO_DISCOVERY: "0" },
      cwd: configDir,
    },
    ...options,
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

/** A server whose overview has lost the field this CLI reads. */
const changedServer = async () => {
  const [client, server] = InMemoryTransport.createLinkedPair();
  await createFlamingoMcpServer({
    backend: stubBackend({ orgOverview: async () => ({ orgId: "org_1", name: "Acme" }) as OrgOverview }),
    auth: testAuth(["org:read", "data:read"]),
  }).connect(server);
  return client;
};
const noNetwork = vi.fn(async () => {
  throw new TypeError("fetch failed", { cause: new Error("ENOTFOUND") });
}) as unknown as typeof fetch;

const release = (version: string) => vi.fn(async (_url: RequestInfo | URL) => Response.json({ version }));

describe("a CLI and a server of different versions", () => {
  it("sends its version, and shows the server's own words when that is too old", async () => {
    vi.stubGlobal("fetch", async (_url: string | URL, init?: RequestInit) => {
      const version = new Headers(init?.headers).get(CLI_VERSION_HEADER);
      expect(version).toBe(pkg.version);
      try {
        assertSupportedCli(version, "99.0.0");
      } catch (err) {
        return Response.json((err as FlamingoError).toEnvelope(), { status: (err as FlamingoError).status });
      }
      throw new Error("The version should have been refused.");
    });
    const res = await run(["org", "info", "--json-errors"]);
    expect(res.code).toBe(1);
    expect((JSON.parse(res.stderr) as FlamingoErrorEnvelope).error).toMatchObject({
      code: "CLIENT_VERSION_MISMATCH",
      message: `Flamingo CLI ${pkg.version} is too old for this server, which needs 99.0.0 or newer.`,
      hint: expect.stringContaining("npm install -g @semistrict/flamingo@latest"),
    });
  });

  it("reports an answer it cannot read as a version mismatch", async () => {
    const failed = await run(["records", "query", "--collection", "tasks", "--site", "my-board", "--json-errors"], { transport: changedServer });
    expect(failed.code).toBe(1);
    expect((JSON.parse(failed.stderr) as FlamingoErrorEnvelope).error).toMatchObject({
      code: "CLIENT_VERSION_MISMATCH",
      details: { cliVersion: pkg.version, reason: expect.stringContaining("undefined") },
    });

    const status = await run(["status"], { transport: changedServer, fetch: noNetwork });
    expect(JSON.parse(status.stdout)).toMatchObject({
      connected: false,
      connectionError: expect.stringContaining("different versions"),
      connectionHint: expect.stringContaining("npm install -g"),
      cli: { version: pkg.version },
    });
  });

  it("leaves a request that failed alone", async () => {
    const status = await run(["status"], {
      transport: async () => {
        throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
      },
      fetch: noNetwork,
    });
    expect(JSON.parse(status.stdout)).toMatchObject({ connected: false, connectionError: "fetch failed" });
  });

  it("says in `status` and `doctor` when a newer version is out", async () => {
    const newer = release("99.1.0");
    const status = await run(["status"], { transport: changedServer, fetch: newer });
    expect(JSON.parse(status.stdout)).toMatchObject({
      cli: { version: pkg.version, newerVersion: "99.1.0", update: "npm install -g @semistrict/flamingo@latest" },
    });
    expect(newer).toHaveBeenCalledWith("https://registry.npmjs.org/@semistrict%2fflamingo/latest", expect.anything());

    const doctor = await run(["doctor"], { transport: changedServer, fetch: newer });
    expect((JSON.parse(doctor.stdout) as { checks: unknown[] }).checks[0]).toMatchObject({
      id: "cli",
      status: "warn",
      message: expect.stringContaining("99.1.0 is out"),
    });

    const current = await run(["status"], { transport: changedServer, fetch: release(pkg.version) });
    expect((JSON.parse(current.stdout) as { cli: unknown }).cli).toEqual({ version: pkg.version });

    const offline = release("99.1.0");
    await run(["status", "--offline"], { fetch: offline });
    expect(offline).not.toHaveBeenCalled();
  });
});
