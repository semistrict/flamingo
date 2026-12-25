import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import type {
  AuditLogQueryResponse,
  OrgOverview,
  Team,
  TeamDetails,
  TeamMember,
  UsageReport,
} from "@flamingo/protocol";
import { CLI_COMMANDS, runCli } from "./cli.ts";
import { SERVER_COMMANDS } from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-org-teams-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-org-teams-work-"));
});

afterEach(async () => {
  await rm(configDir, { recursive: true, force: true });
  await rm(workDir, { recursive: true, force: true });
});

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
    sites: [
      {
        id: "site_1",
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

function makeUsageReport(siteId?: string): UsageReport {
  return {
    orgId: "org_1",
    ...(siteId ? { siteId } : {}),
    periodStart: "2026-06-01T00:00:00.000Z",
    periodEnd: "2026-07-01T00:00:00.000Z",
    totals: {
      "op.read": 120,
      "op.write": 45,
      "op.delete": 5,
      "rt.event": 10,
      "rt.conn_sec": 60,
      "asset.ingress_bytes": 0,
      "asset.storage_byte_hours": 0,
      "asset.egress_ops": 0,
      "mcp.tool_call": 18,
      "api.call": 2,
      "code.execute": 3,
      "binding.open": 1,
    },
    quota: {
      opsLimit: 100_000,
      opsUsed: 250,
      opsRemaining: 99_750,
      storageBytesLimit: 1_000_000_000,
      storageBytesUsed: 1024,
      resetsAt: "2027-01-01T00:00:00.000Z",
    },
  };
}

function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: "tm_eng1",
    slug: "engineering",
    name: "Engineering",
    description: "Core product engineering",
    color: null,
    external: false,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    memberCount: 2,
    ...overrides,
  };
}

function makeTeamDetails(overrides: Partial<TeamDetails> = {}): TeamDetails {
  return {
    ...makeTeam(),
    members: [
      { userId: "usr_alice", role: "lead", addedAt: "2026-06-01T00:00:00.000Z" },
      { userId: "usr_bob", role: "member", addedAt: "2026-06-02T00:00:00.000Z" },
    ],
    sites: [{ siteId: "site_1", roles: ["editor"] }],
    ...overrides,
  };
}

describe("flamingo org & teams CLI workflows", () => {
  it("has zero path collisions with flattened `org *` and `teams *` commands", async () => {
    const paths = CLI_COMMANDS.map((cmd) => cmd.path.join(" "));
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).not.toContain("org manage");
    expect(paths).not.toContain("teams manage");

    const serverPaths = SERVER_COMMANDS.map((c) => c.path.join(" "));
    expect(serverPaths).toContain("org inspect");
    expect(serverPaths).toContain("org set-theme");
    expect(serverPaths).toContain("teams update");
    expect(serverPaths).toContain("teams set-member-role");

    const workflowPaths = WORKFLOW_COMMANDS.map((c) => c.path.join(" "));
    for (const expected of [
      "org info",
      "org members",
      "org usage",
      "org audit",
      "teams list",
      "teams get",
      "teams create",
      "teams rename",
      "teams add-member",
      "teams remove-member",
      "teams delete",
    ]) {
      expect(workflowPaths).toContain(expected);
    }

    const orgInspectHelp = await runTestCli(["org", "inspect", "--help"], { failOnConnect: true });
    expect(orgInspectHelp.code, orgInspectHelp.stderr).toBe(0);
    expect(orgInspectHelp.stdout).toContain("MCP tool: org_inspect");

    const orgSetThemeHelp = await runTestCli(["org", "set-theme", "--help"], { failOnConnect: true });
    expect(orgSetThemeHelp.code, orgSetThemeHelp.stderr).toBe(0);
    expect(orgSetThemeHelp.stdout).toContain("MCP tool: org_manage (action: set_theme)");

    const teamsRoleHelp = await runTestCli(["teams", "set-member-role", "--help"], { failOnConnect: true });
    expect(teamsRoleHelp.code, teamsRoleHelp.stderr).toBe(0);
    expect(teamsRoleHelp.stdout).toContain("MCP tool: teams_manage (action: set_member_role)");
  });

  it("handles `org info` calling org_inspect({ section: 'overview' }) without requiring --site", async () => {
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () => makeOverview());

    const res = await runTestCli(["org", "info"], {
      backend: { orgOverview },
      env: { FLAMINGO_SITE_ID: "site_env_ignored" },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(orgOverview).toHaveBeenCalledTimes(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ orgId: "org_1", name: "Acme Corp" });

    // Read-only `org info` rejects --dry-run offline.
    const dryRejected = await runTestCli(["org", "info", "--dry-run", "--json-errors"], { failOnConnect: true });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", message: "'org info' does not support --dry-run." },
    });
  });

  it("handles `org members` calling org_inspect({ section: 'members' })", async () => {
    const list = {
      count: 1,
      source: "sign_ins" as const,
      members: [{ userId: "usr_1", displayName: "Ada", email: "ada@acme.example", roles: ["admin"], status: "active" }],
    };
    const orgMembers = vi.fn<FlamingoBackend["orgMembers"]>(async () => list);
    const res = await runTestCli(["org", "members"], { backend: { orgMembers } });
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual(list);
  });

  it("handles `org usage` calling org_inspect({ section: 'usage' }), honoring optional explicit --site only", async () => {
    const orgOverview = vi.fn<FlamingoBackend["orgOverview"]>(async () => makeOverview());
    const usageReport = vi.fn<FlamingoBackend["usageReport"]>(async (_auth, input) => makeUsageReport(input.siteId));

    // Env FLAMINGO_SITE_ID does NOT implicitly filter org usage.
    const orgWide = await runTestCli(["org", "usage"], {
      backend: { usageReport },
      env: { FLAMINGO_SITE_ID: "site_1" },
    });
    expect(orgWide.code, orgWide.stderr).toBe(0);
    expect(usageReport).toHaveBeenCalledTimes(1);
    expect(usageReport.mock.calls[0]![1]).toEqual({});
    expect(JSON.parse(orgWide.stdout)).toMatchObject({ orgId: "org_1" });

    // Explicit --site resolves database name or ID and passes siteId filter.
    const scoped = await runTestCli(["org", "usage", "--site", "Tasks App"], {
      backend: { orgOverview, usageReport },
    });
    expect(scoped.code, scoped.stderr).toBe(0);
    expect(usageReport).toHaveBeenCalledTimes(2);
    expect(usageReport.mock.calls[1]![1]).toEqual({ siteId: "site_1" });
    expect(JSON.parse(scoped.stdout)).toMatchObject({ orgId: "org_1", siteId: "site_1" });

    // Read-only `org usage` rejects --dry-run offline.
    const dryRejected = await runTestCli(["org", "usage", "--dry-run", "--json-errors"], { failOnConnect: true });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", message: "'org usage' does not support --dry-run." },
    });
  });

  it("handles `org audit` forwarding all filter flags to org_inspect(section='audit_log')", async () => {
    const orgAuditLog = vi.fn<FlamingoBackend["orgAuditLog"]>(
      async (): Promise<AuditLogQueryResponse> => ({
        entries: [],
        nextCursor: "cur_next",
      }),
    );

    const res = await runTestCli(
      [
        "org",
        "audit",
        "--action",
        "org.theme.set",
        "--resource-type",
        "org",
        "--resource-id",
        "org_1",
        "--actor-id",
        "usr_42",
        "--since",
        "2026-06-01T00:00:00.000Z",
        "--until",
        "2026-06-02T00:00:00.000Z",
        "--limit",
        "25",
        "--cursor",
        "cur_1",
      ],
      { backend: { orgAuditLog } },
    );
    expect(res.code, res.stderr).toBe(0);
    expect(orgAuditLog).toHaveBeenCalledTimes(1);
    expect(orgAuditLog.mock.calls[0]![1]).toEqual({
      action: "org.theme.set",
      resourceType: "org",
      resourceId: "org_1",
      actorId: "usr_42",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-02T00:00:00.000Z",
      limit: 25,
      cursor: "cur_1",
    });
    expect(JSON.parse(res.stdout)).toEqual({ entries: [], nextCursor: "cur_next" });

    // Default call with no flags uses org_inspect default limit (50).
    const plain = await runTestCli(["org", "audit"], { backend: { orgAuditLog } });
    expect(plain.code, plain.stderr).toBe(0);
    expect(orgAuditLog).toHaveBeenCalledTimes(2);
    expect(orgAuditLog.mock.calls[1]![1]).toEqual({ limit: 50 });

    // Read-only `org audit` rejects --dry-run offline.
    const dryRejected = await runTestCli(["org", "audit", "--dry-run", "--json-errors"], { failOnConnect: true });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: { code: "INVALID_QUERY", message: "'org audit' does not support --dry-run." },
    });
  });

  it("validates `org audit` --since and --until as ISO-8601 timestamps offline", async () => {
    for (const flag of ["since", "until"] as const) {
      const bad = await runTestCli(["org", "audit", `--${flag}`, "not-a-date", "--json-errors"], {
        failOnConnect: true,
      });
      expect(bad.code).toBe(1);
      expect(bad.transport).not.toHaveBeenCalled();
      const parsed = JSON.parse(bad.stderr);
      expect(parsed).toMatchObject({
        error: {
          code: "INVALID_QUERY",
          message: `Invalid --${flag} timestamp 'not-a-date': expected an ISO-8601 UTC timestamp.`,
          details: { flag, value: "not-a-date" },
        },
      });
      expect(parsed.error.hint).toContain("2026-");
    }

    const orgAuditLog = vi.fn<FlamingoBackend["orgAuditLog"]>(
      async (): Promise<AuditLogQueryResponse> => ({
        entries: [],
        nextCursor: null,
      }),
    );

    const ok = await runTestCli(["org", "audit", "--since", "2026-12-01T00:00:00Z"], {
      backend: { orgAuditLog },
    });
    expect(ok.code, ok.stderr).toBe(0);
    expect(orgAuditLog).toHaveBeenCalledTimes(1);
    expect(orgAuditLog.mock.calls[0]![1]).toEqual({
      since: "2026-12-01T00:00:00Z",
      limit: 50,
    });

    const okOffset = await runTestCli(
      ["org", "audit", "--since", "2026-12-01T00:00:00Z", "--until", "2026-12-02T02:00:00+02:00"],
      { backend: { orgAuditLog } },
    );
    expect(okOffset.code, okOffset.stderr).toBe(0);
    expect(orgAuditLog).toHaveBeenCalledTimes(2);
    expect(orgAuditLog.mock.calls[1]![1]).toEqual({
      since: "2026-12-01T00:00:00Z",
      until: "2026-12-02T02:00:00+02:00",
      limit: 50,
    });
  });

  it("handles `teams list` and `teams get <teamId>` via org_inspect({ section: 'teams' })", async () => {
    const teamsList = vi.fn<FlamingoBackend["teamsList"]>(async () => [makeTeam()]);
    const getTeam = vi.fn(async () => makeTeamDetails());
    const team = vi.fn<FlamingoBackend["team"]>(() => ({
      get: getTeam,
      update: async () => makeTeam(),
      delete: async () => ({ deleted: true as const, teamId: "tm_eng1" }),
      addMember: async () => ({ userId: "usr_1", role: "member", addedAt: "2026-06-01T00:00:00.000Z" }),
      setMemberRole: async () => ({ userId: "usr_1", role: "lead", addedAt: "2026-06-01T00:00:00.000Z" }),
      removeMember: async () => ({ removed: true as const, teamId: "tm_eng1", userId: "usr_1" }),
    }));

    const listed = await runTestCli(["teams", "list"], { backend: { teamsList } });
    expect(listed.code, listed.stderr).toBe(0);
    expect(teamsList).toHaveBeenCalledTimes(1);
    expect(JSON.parse(listed.stdout)).toMatchObject([{ id: "tm_eng1", slug: "engineering" }]);

    const fetched = await runTestCli(["teams", "get", "  tm_eng1  "], { backend: { team } });
    expect(fetched.code, fetched.stderr).toBe(0);
    expect(team).toHaveBeenCalledWith(expect.anything(), "tm_eng1");
    expect(getTeam).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetched.stdout)).toMatchObject({
      id: "tm_eng1",
      members: [{ userId: "usr_alice", role: "lead" }, { userId: "usr_bob", role: "member" }],
    });

    // Read-only `teams list` and `teams get` reject --dry-run offline.
    for (const argv of [
      ["teams", "list", "--dry-run", "--json-errors"],
      ["teams", "get", "tm_eng1", "--dry-run", "--json-errors"],
    ]) {
      const dryRejected = await runTestCli(argv, { failOnConnect: true });
      expect(dryRejected.code).toBe(1);
      expect(dryRejected.transport).not.toHaveBeenCalled();
      expect(JSON.parse(dryRejected.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }
  });

  it("handles `teams create` forwarding, slug normalization, optional --description, and offline --dry-run", async () => {
    const assertOrgAdmin = vi.fn<FlamingoBackend["assertOrgAdmin"]>(async () => {});
    const teamCreate = vi.fn<FlamingoBackend["teamCreate"]>(async (_auth, input) =>
      makeTeam({
        slug: input.slug,
        name: input.name,
        description: input.description ?? null,
      }),
    );

    const dry = await runTestCli(
      ["teams", "create", "  Core-Eng  ", "  Core Engineering  ", "--description", "  Platform team  ", "--dry-run"],
      { failOnConnect: true },
    );
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "teams create",
      toolName: "teams_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "create",
        slug: "core-eng",
        name: "Core Engineering",
        description: "Platform team",
      },
    });

    const dryMinimal = await runTestCli(["teams", "create", "design", "Design", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryMinimal.code, dryMinimal.stderr).toBe(0);
    expect(JSON.parse(dryMinimal.stdout)).toEqual({
      command: "teams create",
      toolName: "teams_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "create",
        slug: "design",
        name: "Design",
      },
    });

    const created = await runTestCli(
      ["teams", "create", "Core-Eng", "Core Engineering", "--description", "Platform team"],
      { backend: { assertOrgAdmin, teamCreate } },
    );
    expect(created.code, created.stderr).toBe(0);
    expect(assertOrgAdmin).toHaveBeenCalledTimes(1);
    expect(teamCreate).toHaveBeenCalledTimes(1);
    expect(teamCreate.mock.calls[0]![1]).toEqual({
      slug: "core-eng",
      name: "Core Engineering",
      description: "Platform team",
    });
    expect(JSON.parse(created.stdout)).toMatchObject({
      slug: "core-eng",
      name: "Core Engineering",
      description: "Platform team",
    });
  });

  it("handles `teams rename` forwarding, optional --description (including '' to clear), and offline --dry-run", async () => {
    const assertOrgAdmin = vi.fn<FlamingoBackend["assertOrgAdmin"]>(async () => {});
    const update = vi.fn(async (patch: { name?: string; description?: string | null }) =>
      makeTeam({
        name: patch.name ?? "Engineering",
        description: patch.description === undefined ? "Core product engineering" : patch.description,
      }),
    );
    const team = vi.fn<FlamingoBackend["team"]>(() => ({
      get: async () => makeTeamDetails(),
      update,
      delete: async () => ({ deleted: true as const, teamId: "tm_eng1" }),
      addMember: async () => ({ userId: "usr_1", role: "member", addedAt: "2026-06-01T00:00:00.000Z" }),
      setMemberRole: async () => ({ userId: "usr_1", role: "lead", addedAt: "2026-06-01T00:00:00.000Z" }),
      removeMember: async () => ({ removed: true as const, teamId: "tm_eng1", userId: "usr_1" }),
    }));

    const dry = await runTestCli(
      ["teams", "rename", "tm_eng1", "  Platform Engineering  ", "--description", "Owns runtime", "--dry-run"],
      { failOnConnect: true },
    );
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "teams rename",
      toolName: "teams_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "update",
        teamId: "tm_eng1",
        name: "Platform Engineering",
        description: "Owns runtime",
      },
    });

    const renamed = await runTestCli(["teams", "rename", "tm_eng1", "Platform Engineering"], {
      backend: { assertOrgAdmin, team },
    });
    expect(renamed.code, renamed.stderr).toBe(0);
    expect(team).toHaveBeenCalledWith(expect.anything(), "tm_eng1");
    expect(update).toHaveBeenCalledWith({ name: "Platform Engineering" });

    const clearedDesc = await runTestCli(["teams", "rename", "tm_eng1", "Platform", "--description", ""], {
      backend: { assertOrgAdmin, team },
    });
    expect(clearedDesc.code, clearedDesc.stderr).toBe(0);
    expect(update).toHaveBeenLastCalledWith({ name: "Platform", description: null });
    expect(JSON.parse(clearedDesc.stdout)).toMatchObject({ name: "Platform", description: null });
  });

  it("handles `teams add-member` with default and explicit --role and offline --dry-run", async () => {
    const assertOrgAdmin = vi.fn<FlamingoBackend["assertOrgAdmin"]>(async () => {});
    const addMember = vi.fn(async (userId: string, role: "lead" | "member"): Promise<TeamMember> => ({
      userId,
      role,
      addedAt: "2026-06-03T00:00:00.000Z",
    }));
    const team = vi.fn<FlamingoBackend["team"]>(() => ({
      get: async () => makeTeamDetails(),
      update: async () => makeTeam(),
      delete: async () => ({ deleted: true as const, teamId: "tm_eng1" }),
      addMember,
      setMemberRole: async () => ({ userId: "usr_1", role: "lead", addedAt: "2026-06-01T00:00:00.000Z" }),
      removeMember: async () => ({ removed: true as const, teamId: "tm_eng1", userId: "usr_1" }),
    }));

    const dryDefault = await runTestCli(["teams", "add-member", "tm_eng1", "usr_carol", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryDefault.code, dryDefault.stderr).toBe(0);
    expect(dryDefault.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryDefault.stdout)).toEqual({
      command: "teams add-member",
      toolName: "teams_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "add_member",
        teamId: "tm_eng1",
        userId: "usr_carol",
      },
    });

    const dryLead = await runTestCli(
      ["teams", "add-member", "tm_eng1", "usr_carol", "--role", "LEAD", "--dry-run"],
      { failOnConnect: true },
    );
    expect(dryLead.code, dryLead.stderr).toBe(0);
    expect(JSON.parse(dryLead.stdout)).toEqual({
      command: "teams add-member",
      toolName: "teams_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "add_member",
        teamId: "tm_eng1",
        userId: "usr_carol",
        role: "lead",
      },
    });

    const addedDefault = await runTestCli(["teams", "add-member", "tm_eng1", "usr_carol"], {
      backend: { assertOrgAdmin, team },
    });
    expect(addedDefault.code, addedDefault.stderr).toBe(0);
    expect(addMember).toHaveBeenCalledWith("usr_carol", "member");

    const addedLead = await runTestCli(["teams", "add-member", "tm_eng1", "usr_dave", "--role", "lead"], {
      backend: { assertOrgAdmin, team },
    });
    expect(addedLead.code, addedLead.stderr).toBe(0);
    expect(addMember).toHaveBeenLastCalledWith("usr_dave", "lead");
    expect(JSON.parse(addedLead.stdout)).toMatchObject({ userId: "usr_dave", role: "lead" });
  });

  it("handles `teams remove-member` confirmation, decline, --force, and offline --dry-run (no prompt)", async () => {
    const assertOrgAdmin = vi.fn<FlamingoBackend["assertOrgAdmin"]>(async () => {});
    const removeMember = vi.fn(async (userId: string) => ({
      removed: true as const,
      teamId: "tm_eng1",
      userId,
    }));
    const team = vi.fn<FlamingoBackend["team"]>(() => ({
      get: async () => makeTeamDetails(),
      update: async () => makeTeam(),
      delete: async () => ({ deleted: true as const, teamId: "tm_eng1" }),
      addMember: async () => ({ userId: "usr_1", role: "member", addedAt: "2026-06-01T00:00:00.000Z" }),
      setMemberRole: async () => ({ userId: "usr_1", role: "lead", addedAt: "2026-06-01T00:00:00.000Z" }),
      removeMember,
    }));

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["teams", "remove-member", "tm_eng1", "usr_bob", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "teams remove-member tm_eng1 usr_bob", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts cleanly with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["teams", "remove-member", "tm_eng1", "usr_bob"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm teams remove-member tm_eng1 usr_bob? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept executes remove_member.
    const accepted = await runTestCli(["teams", "remove-member", "tm_eng1", "usr_bob"], {
      backend: { assertOrgAdmin, team },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(removeMember).toHaveBeenCalledTimes(1);
    expect(removeMember).toHaveBeenCalledWith("usr_bob");
    expect(JSON.parse(accepted.stdout)).toEqual({ removed: true, teamId: "tm_eng1", userId: "usr_bob" });

    // --force bypasses confirmation prompt.
    const confirmSpy = vi.fn(async () => true);
    const forced = await runTestCli(["teams", "remove-member", "tm_eng1", "usr_alice", "--force"], {
      backend: { assertOrgAdmin, team },
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(removeMember).toHaveBeenLastCalledWith("usr_alice");

    // --dry-run validates offline without prompting or connecting.
    const dry = await runTestCli(["teams", "remove-member", "tm_eng1", "usr_bob", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "teams remove-member",
      toolName: "teams_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "remove_member",
        teamId: "tm_eng1",
        userId: "usr_bob",
      },
    });
  });

  it("handles `teams delete` confirmation, decline, --force, and offline --dry-run (no prompt)", async () => {
    const assertOrgAdmin = vi.fn<FlamingoBackend["assertOrgAdmin"]>(async () => {});
    const deleteTeam = vi.fn(async () => ({ deleted: true as const, teamId: "tm_eng1" }));
    const team = vi.fn<FlamingoBackend["team"]>(() => ({
      get: async () => makeTeamDetails(),
      update: async () => makeTeam(),
      delete: deleteTeam,
      addMember: async () => ({ userId: "usr_1", role: "member", addedAt: "2026-06-01T00:00:00.000Z" }),
      setMemberRole: async () => ({ userId: "usr_1", role: "lead", addedAt: "2026-06-01T00:00:00.000Z" }),
      removeMember: async () => ({ removed: true as const, teamId: "tm_eng1", userId: "usr_1" }),
    }));

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["teams", "delete", "tm_eng1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "teams delete tm_eng1", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts cleanly with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["teams", "delete", "tm_eng1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm teams delete tm_eng1? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept executes delete.
    const accepted = await runTestCli(["teams", "delete", "tm_eng1"], {
      backend: { assertOrgAdmin, team },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(deleteTeam).toHaveBeenCalledTimes(1);
    expect(JSON.parse(accepted.stdout)).toEqual({ deleted: true, teamId: "tm_eng1" });

    // --force bypasses confirmation prompt.
    const confirmSpy = vi.fn(async () => true);
    const forced = await runTestCli(["teams", "delete", "tm_eng1", "--force"], {
      backend: { assertOrgAdmin, team },
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(deleteTeam).toHaveBeenCalledTimes(2);

    // --dry-run validates offline without prompting or connecting.
    const dry = await runTestCli(["teams", "delete", "tm_eng1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "teams delete",
      toolName: "teams_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "delete",
        teamId: "tm_eng1",
      },
    });
  });

  it("rejects invalid team IDs, slugs, names, descriptions, user IDs, roles, and audit flags with INVALID_QUERY offline", async () => {
    const cases: string[][] = [
      ["org", "usage", "--site", "   ", "--json-errors"],
      ["org", "audit", "--limit", "0", "--json-errors"],
      ["org", "audit", "--limit", "101", "--json-errors"],
      ["org", "audit", "--limit", "-5", "--json-errors"],
      ["org", "audit", "--limit", "abc", "--json-errors"],
      ["org", "audit", "--limit", "10.5", "--json-errors"],
      ["org", "audit", "--action", "not.a.real.action", "--json-errors"],
      ["org", "audit", "--resource-type", "invalid-resource", "--json-errors"],
      ["org", "audit", "--resource-id", "   ", "--json-errors"],
      ["org", "audit", "--actor-id", "   ", "--json-errors"],
      ["org", "audit", "--since", "   ", "--json-errors"],
      ["org", "audit", "--until", "   ", "--json-errors"],
      ["org", "audit", "--cursor", "   ", "--json-errors"],
      ["teams", "get", "not_a_team_id", "--json-errors"],
      ["teams", "get", "tm_bad-id", "--json-errors"],
      ["teams", "create", "x", "Too Short Slug", "--json-errors"],
      ["teams", "create", "-bad", "Leading Hyphen", "--json-errors"],
      ["teams", "create", "bad-", "Trailing Hyphen", "--json-errors"],
      ["teams", "create", "bad_slug", "Underscore Slug", "--json-errors"],
      ["teams", "create", "bad--slug", "Double Hyphen", "--json-errors"],
      ["teams", "create", "s".repeat(49), "Too Long Slug", "--json-errors"],
      ["teams", "create", "eng", "   ", "--json-errors"],
      ["teams", "create", "eng", "n".repeat(97), "--json-errors"],
      ["teams", "create", "eng", "Engineering", "--description", "   ", "--json-errors"],
      ["teams", "create", "eng", "Engineering", "--description", "d".repeat(1025), "--json-errors"],
      ["teams", "rename", "bad_team", "Engineering", "--json-errors"],
      ["teams", "rename", "tm_eng1", "   ", "--json-errors"],
      ["teams", "rename", "tm_eng1", "n".repeat(97), "--json-errors"],
      ["teams", "rename", "tm_eng1", "Engineering", "--description", "   ", "--json-errors"],
      ["teams", "rename", "tm_eng1", "Engineering", "--description", "d".repeat(1025), "--json-errors"],
      ["teams", "add-member", "bad_team", "usr_1", "--json-errors"],
      ["teams", "add-member", "tm_eng1", "not_a_user", "--json-errors"],
      ["teams", "add-member", "tm_eng1", "usr_1", "--role", "admin", "--json-errors"],
      ["teams", "remove-member", "bad_team", "usr_1", "--json-errors"],
      ["teams", "remove-member", "tm_eng1", "not_a_user", "--json-errors"],
      ["teams", "delete", "bad_team", "--json-errors"],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }
  });
});
