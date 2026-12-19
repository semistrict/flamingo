import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { FLAMINGO_MCP_SCOPES, type OrgOverview } from "@flamingo/protocol";
import { CLI_COMMANDS, runCli } from "./cli.ts";
import { SERVER_COMMANDS } from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";
import { APIS_CONNECTIONS_COMMANDS } from "./commands/workflows/apis-connections.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-apis-conn-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-apis-conn-work-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
});

const CONNECTIONS_SCOPES = [...FLAMINGO_MCP_SCOPES, "connections:manage"];

async function runTestCli(
  argv: string[],
  opts: {
    backend?: Partial<FlamingoBackend>;
    scopes?: string[];
    env?: Record<string, string | undefined>;
    isInteractive?: boolean;
    confirm?: (prompt: string) => Promise<boolean>;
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
      auth: testAuth(opts.scopes),
    }).connect(serverSide);
    return clientSide;
  });

  const code = await runCli(argv, {
    io: {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      env: { FLAMINGO_CONFIG_DIR: configDir, FLAMINGO_URL: "http://127.0.0.1:8787", ...opts.env },
      cwd: workDir,
      isInteractive: opts.isInteractive,
      confirm: opts.confirm,
    },
    transport,
  });

  return {
    code,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    transport,
  };
}

function makeOverview(): OrgOverview {
  return {
    orgId: "org_1",
    name: "Acme Corp",
    plan: "pro",
    databases: [
      {
        id: "db_1",
        orgId: "org_1",
        ownerId: "usr_1",
        name: "Tasks App",
        folderId: null,
        createdAt: "2026-06-01T00:00:00.000Z",
      },
    ],
    folders: [],
    agents: [],
    oidcProviders: [],
    quota: {
      opsLimit: 100_000,
      opsUsed: 250,
      opsRemaining: 99_750,
      storageBytesUsed: 1024,
      storageBytesLimit: 1_000_000_000,
      resetsAt: "2027-01-01T00:00:00.000Z",
    },
  };
}

function makeConnectionsOverview() {
  return {
    accounts: [],
    incomplete: false,
    members: [{ id: "usr_1", label: "You" }],
    workloadIdentityIssuer: "https://flamingo.test/oidc/org_1",
    requests: [],
    callbackUrl: "https://flamingo.test/oauth/apis/callback",
    url: "https://flamingo.test/v1/orgs/org_1/connections",
    connections: [
      {
        name: "github",
        revision: "rev_gh_1",
        suspended: false,
        manages: true,
        maintainers: ["usr_1"],
        registration: { kind: "oauth2", preset: "github", hosts: ["api.github.com"] },
        grants: [],
      },
      {
        name: "stripe",
        revision: "rev_st_1",
        suspended: false,
        manages: true,
        maintainers: ["usr_1"],
        registration: { kind: "bearer", preset: "stripe", hosts: ["api.stripe.com"] },
        grants: [],
      },
    ],
  };
}

function makeApisListPayload() {
  return {
    callbackUrl: "https://flamingo.test/oauth/apis/callback",
    apis: [
      {
        id: "github",
        hosts: ["api.github.com"],
        paths: ["/user", "/repos/*"],
        methods: ["GET"],
        auth: { type: "oauth2", preset: "github", clientId: "cid_1", clientSecret: { $secret: true, hint: "…1234" } },
        status: { id: "github", connected: true },
      },
      {
        id: "stripe",
        hosts: ["api.stripe.com"],
        paths: ["/v1/customers"],
        methods: ["GET", "POST"],
        auth: { type: "headers", headers: { Authorization: { $secret: true, hint: "…9999" } }, query: {} },
        status: null,
      },
    ],
  };
}

describe("flamingo apis & connections CLI workflows", () => {
  it("has zero path collisions with flattened `connections *` / `apis *` server commands", async () => {
    const paths = CLI_COMMANDS.map((cmd) => cmd.path.join(" "));
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).not.toContain("connections manage");
    expect(paths).not.toContain("apis manage");

    for (const cmd of APIS_CONNECTIONS_COMMANDS) {
      expect(cmd.category).toBe("Outside APIs & Secrets");
    }

    const serverPaths = SERVER_COMMANDS.map((c) => c.path.join(" "));
    const expectedServerCommands: Array<[string, string]> = [
      ["connections catalog", "connections_catalog"],
      ["connections inspect", "connections_inspect"],
      ["connections create", "connections_manage"],
      ["connections rotate", "connections_manage"],
      ["connections grant", "connections_manage"],
      ["connections connect", "connections_connect"],
      ["apis install", "apis_manage"],
      ["apis fetch", "apis_fetch"],
    ];
    for (const [cmdPath, toolName] of expectedServerCommands) {
      expect(serverPaths).toContain(cmdPath);
      const help = await runTestCli([...cmdPath.split(" "), "--help"], { failOnConnect: true });
      expect(help.code, help.stderr).toBe(0);
      expect(help.stdout).toContain(`MCP tool: ${toolName}`);
    }

    const workflowPaths = WORKFLOW_COMMANDS.map((c) => c.path.join(" "));
    for (const expected of [
      "connections list",
      "connections get",
      "apis list",
      "apis get",
      "apis remove",
      "apis request-secret",
    ]) {
      expect(workflowPaths).toContain(expected);
    }
  });

  it("handles `connections list` via connections_inspect({ section: 'overview' }) without requiring --db", async () => {
    const overview = makeConnectionsOverview();
    const connectionsInspect = vi.fn<FlamingoBackend["connectionsInspect"]>(async () => overview);

    const res = await runTestCli(["connections", "list"], {
      backend: { connectionsInspect },
      scopes: CONNECTIONS_SCOPES,
      env: { FLAMINGO_DATABASE_ID: "db_env_ignored" },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(connectionsInspect).toHaveBeenCalledTimes(1);
    expect(connectionsInspect.mock.calls[0]![1]).toBe("overview");
    expect(JSON.parse(res.stdout)).toEqual(overview);

    // Read-only `connections list` rejects --dry-run offline.
    const dryRejected = await runTestCli(["connections", "list", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", message: "'connections list' does not support --dry-run." },
    });
  });

  it("handles `connections get <name>` via exact client-side lookup and returns NOT_FOUND when absent", async () => {
    const overview = makeConnectionsOverview();
    const connectionsInspect = vi.fn<FlamingoBackend["connectionsInspect"]>(async () => overview);

    const found = await runTestCli(["connections", "get", "  stripe  "], {
      backend: { connectionsInspect },
      scopes: CONNECTIONS_SCOPES,
    });
    expect(found.code, found.stderr).toBe(0);
    expect(connectionsInspect).toHaveBeenCalledTimes(1);
    expect(connectionsInspect.mock.calls[0]![1]).toBe("overview");
    expect(JSON.parse(found.stdout)).toEqual(overview.connections[1]);

    // Missing connection returns NOT_FOUND.
    const missing = await runTestCli(["connections", "get", "slack", "--json-errors"], {
      backend: { connectionsInspect },
      scopes: CONNECTIONS_SCOPES,
    });
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stderr)).toMatchObject({
      error: {
        code: "NOT_FOUND",
        message: "Connection 'slack' was not found.",
        details: { name: "slack" },
      },
    });

    // Read-only `connections get` rejects --dry-run offline.
    const dryRejected = await runTestCli(["connections", "get", "github", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", message: "'connections get' does not support --dry-run." },
    });
  });

  it("handles `apis list` via apis_manage({ action: 'list', databaseId }) and rejects --dry-run offline", async () => {
    const payload = makeApisListPayload();
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () => makeOverview());
    const apisList = vi.fn<FlamingoBackend["apisList"]>(async () => payload);

    // Works with direct database ID.
    const byId = await runTestCli(["apis", "list", "--db", "db_1"], {
      backend: { apisList },
    });
    expect(byId.code, byId.stderr).toBe(0);
    expect(apisList).toHaveBeenCalledTimes(1);
    expect(apisList.mock.calls[0]![1]).toEqual({ databaseId: "db_1" });
    expect(JSON.parse(byId.stdout)).toEqual(payload);

    // Resolves friendly database name via orgOverview.
    const byName = await runTestCli(["apis", "list", "--db", "Tasks App"], {
      backend: { orgOverview, apisList },
    });
    expect(byName.code, byName.stderr).toBe(0);
    expect(apisList).toHaveBeenCalledTimes(2);
    expect(apisList.mock.calls[1]![1]).toEqual({ databaseId: "db_1" });

    // Read-only `apis list` rejects --dry-run offline.
    const dryRejected = await runTestCli(["apis", "list", "--db", "db_1", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", message: "'apis list' does not support --dry-run." },
    });
  });

  it("handles `apis get <id>` via exact client-side lookup on apis_manage(list) and returns NOT_FOUND when absent", async () => {
    const payload = makeApisListPayload();
    const apisList = vi.fn<FlamingoBackend["apisList"]>(async () => payload);

    const found = await runTestCli(["apis", "get", "  github  ", "--db", "db_1"], {
      backend: { apisList },
    });
    expect(found.code, found.stderr).toBe(0);
    expect(apisList).toHaveBeenCalledTimes(1);
    expect(apisList.mock.calls[0]![1]).toEqual({ databaseId: "db_1" });
    expect(JSON.parse(found.stdout)).toEqual(payload.apis[0]);

    // Missing API returns NOT_FOUND.
    const missing = await runTestCli(["apis", "get", "linear", "--db", "db_1", "--json-errors"], {
      backend: { apisList },
    });
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stderr)).toMatchObject({
      error: {
        code: "NOT_FOUND",
        message: "Outside API 'linear' was not found in database 'db_1'.",
        details: { databaseId: "db_1", id: "linear" },
      },
    });

    // Missing --db fails before connecting.
    const missingDb = await runTestCli(["apis", "get", "github", "--json-errors"], {
      failOnConnect: true,
    });
    expect(missingDb.code).toBe(1);
    expect(missingDb.transport).not.toHaveBeenCalled();

    // Read-only `apis get` rejects --dry-run offline.
    const dryRejected = await runTestCli(["apis", "get", "github", "--db", "db_1", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", message: "'apis get' does not support --dry-run." },
    });
  });

  it("handles `apis remove <id>` DB-before-prompt ordering, confirmation, --force, and offline --dry-run", async () => {
    const apisRemove = vi.fn<FlamingoBackend["apisRemove"]>(async (_auth, input) => ({
      deleted: true,
      path: `flamingo:apis/${input.id}`,
    }));

    // Invalid <id> fails offline BEFORE prompting or connecting.
    const confirmSpy = vi.fn(async () => true);
    const badId = await runTestCli(["apis", "remove", "bad/id", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(badId.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(badId.transport).not.toHaveBeenCalled();
    expect(JSON.parse(badId.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });

    // Missing --db MUST fail BEFORE prompting the user.
    const missingDb = await runTestCli(["apis", "remove", "github", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(missingDb.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(missingDb.transport).not.toHaveBeenCalled();

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["apis", "remove", "github", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "apis remove db_1 github", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts cleanly with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["apis", "remove", "github", "--db", "db_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm apis remove db_1 github? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept calls apis_manage remove.
    const accepted = await runTestCli(["apis", "remove", "github", "--db", "db_1"], {
      backend: { apisRemove },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(apisRemove).toHaveBeenCalledTimes(1);
    expect(apisRemove.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      id: "github",
    });
    expect(JSON.parse(accepted.stdout)).toEqual({
      deleted: true,
      path: "flamingo:apis/github",
    });

    // --force bypasses interactive prompt and executes remove.
    const forced = await runTestCli(["apis", "remove", "stripe", "--db", "db_1", "--force"], {
      backend: { apisRemove },
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(apisRemove).toHaveBeenCalledTimes(2);
    expect(apisRemove.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      id: "stripe",
    });

    // --dry-run validates offline without prompting or connecting (with and without --db).
    const dryWithDb = await runTestCli(["apis", "remove", "github", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dryWithDb.code, dryWithDb.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dryWithDb.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryWithDb.stdout)).toEqual({
      command: "apis remove",
      toolName: "apis_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "remove",
        id: "github",
      },
    });

    const dryNoDb = await runTestCli(["apis", "remove", "github", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dryNoDb.code, dryNoDb.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(JSON.parse(dryNoDb.stdout)).toEqual({
      command: "apis remove",
      toolName: "apis_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "remove",
        id: "github",
      },
    });
  });

  it("handles `apis request-secret <path> <field>` forwarding, optional --label, and offline --dry-run", async () => {
    const secretsRequest = vi.fn<FlamingoBackend["secretsRequest"]>(async (_auth, input) => ({
      id: "sreq_1",
      path: input.path,
      field: input.field,
      label: input.label ?? null,
      url: "https://flamingo.test/secrets/org_1/db_1/sreq_1",
      expiresAt: "2026-12-19T10:00:00.000Z",
      fulfilledAt: null,
    }));

    // Offline --dry-run with --db and --label (normalizes leading slash on path).
    const dryWithDbAndLabel = await runTestCli(
      [
        "apis",
        "request-secret",
        "/flamingo:apis/github",
        "auth.clientSecret",
        "--label",
        "  GitHub OAuth Client Secret  ",
        "--db",
        "db_1",
        "--dry-run",
      ],
      { failOnConnect: true },
    );
    expect(dryWithDbAndLabel.code, dryWithDbAndLabel.stderr).toBe(0);
    expect(dryWithDbAndLabel.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryWithDbAndLabel.stdout)).toEqual({
      command: "apis request-secret",
      toolName: "apis_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "request_secret",
        path: "flamingo:apis/github",
        field: "auth.clientSecret",
        label: "GitHub OAuth Client Secret",
      },
    });

    // Offline --dry-run without --db or --label omits placeholder databaseId and label.
    const dryNoDb = await runTestCli(
      ["apis", "request-secret", "flamingo:apis/stripe", "auth.headers.Authorization", "--dry-run"],
      { failOnConnect: true },
    );
    expect(dryNoDb.code, dryNoDb.stderr).toBe(0);
    expect(dryNoDb.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryNoDb.stdout)).toEqual({
      command: "apis request-secret",
      toolName: "apis_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "request_secret",
        path: "flamingo:apis/stripe",
        field: "auth.headers.Authorization",
      },
    });

    // Live call without --label.
    const createdMinimal = await runTestCli(
      ["apis", "request-secret", "flamingo:apis/github", "auth.clientSecret", "--db", "db_1"],
      { backend: { secretsRequest } },
    );
    expect(createdMinimal.code, createdMinimal.stderr).toBe(0);
    expect(secretsRequest).toHaveBeenCalledTimes(1);
    expect(secretsRequest.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      path: "flamingo:apis/github",
      field: "auth.clientSecret",
    });
    expect(JSON.parse(createdMinimal.stdout)).toMatchObject({
      id: "sreq_1",
      path: "flamingo:apis/github",
      field: "auth.clientSecret",
      label: null,
    });

    // Live call with --label.
    const createdWithLabel = await runTestCli(
      [
        "apis",
        "request-secret",
        "flamingo:apis/stripe",
        "auth.headers.Authorization",
        "--label",
        "Stripe Live API Key",
        "--db",
        "db_1",
      ],
      { backend: { secretsRequest } },
    );
    expect(createdWithLabel.code, createdWithLabel.stderr).toBe(0);
    expect(secretsRequest).toHaveBeenCalledTimes(2);
    expect(secretsRequest.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      path: "flamingo:apis/stripe",
      field: "auth.headers.Authorization",
      label: "Stripe Live API Key",
    });
    expect(JSON.parse(createdWithLabel.stdout)).toMatchObject({
      path: "flamingo:apis/stripe",
      field: "auth.headers.Authorization",
      label: "Stripe Live API Key",
    });
  });

  it("rejects invalid connection names, API IDs, secret paths, field paths, and labels offline with INVALID_QUERY", async () => {
    const cases: string[][] = [
      // connections get
      ["connections", "get", "   ", "--json-errors"],
      ["connections", "get", "bad name", "--json-errors"],
      ["connections", "get", "bad/name", "--json-errors"],
      ["connections", "get", "bad.name", "--json-errors"],
      ["connections", "get", "c".repeat(65), "--json-errors"],
      // apis get
      ["apis", "get", "   ", "--db", "db_1", "--json-errors"],
      ["apis", "get", ".", "--db", "db_1", "--json-errors"],
      ["apis", "get", "..", "--db", "db_1", "--json-errors"],
      ["apis", "get", "a..b", "--db", "db_1", "--json-errors"],
      ["apis", "get", "foo/bar", "--db", "db_1", "--json-errors"],
      ["apis", "get", "has space", "--db", "db_1", "--json-errors"],
      ["apis", "get", "a".repeat(129), "--db", "db_1", "--json-errors"],
      // apis remove
      ["apis", "remove", "   ", "--db", "db_1", "--json-errors"],
      ["apis", "remove", "..", "--db", "db_1", "--json-errors"],
      ["apis", "remove", "foo/bar", "--db", "db_1", "--json-errors"],
      ["apis", "remove", "a".repeat(129), "--db", "db_1", "--json-errors"],
      // apis request-secret
      ["apis", "request-secret", "   ", "auth.clientSecret", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis", "auth.clientSecret", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:unknown/github", "auth.clientSecret", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis/github", "   ", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis/github", "bad field", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis/github", ".auth", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis/github", "auth..secret", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis/github", "__proto__.secret", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis/github", "auth.constructor", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis/github", "prototype", "--db", "db_1", "--json-errors"],
      ["apis", "request-secret", "flamingo:apis/github", "auth.clientSecret", "--label", "   ", "--db", "db_1", "--json-errors"],
      [
        "apis",
        "request-secret",
        "flamingo:apis/github",
        "auth.clientSecret",
        "--label",
        "x".repeat(201),
        "--db",
        "db_1",
        "--json-errors",
      ],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }
  });
});
