import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import {
  MAX_SLUG_LENGTH,
  type AuditLogQueryResponse,
  type CheckpointRecord,
  type ClonedDatabase,
  type DatabaseMeta,
} from "@flamingo/protocol";
import { CLI_COMMANDS, runCli } from "./cli.ts";
import { SERVER_COMMANDS } from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-db-wf-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-db-wf-work-"));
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

function makeDatabaseMeta(overrides: Partial<DatabaseMeta> = {}): DatabaseMeta {
  return {
    id: "db_1",
    orgId: "org_1",
    name: "Acme Tracker",
    slug: "acme-tracker",
    ownerId: "usr_1",
    folderId: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("flamingo database lifecycle CLI workflows", () => {
  it("has zero path collisions with flattened `database *` and `database inspect` commands", async () => {
    const paths = CLI_COMMANDS.map((cmd) => cmd.path.join(" "));
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).not.toContain("database manage");

    const serverPaths = SERVER_COMMANDS.map((c) => c.path.join(" "));
    expect(serverPaths).toContain("database update");
    expect(serverPaths).toContain("database folder-create");
    expect(serverPaths).toContain("database folder-rename");
    expect(serverPaths).toContain("database folder-delete");
    expect(serverPaths).toContain("database inspect");

    const workflowPaths = WORKFLOW_COMMANDS.map((c) => c.path.join(" "));
    for (const expected of [
      "database create",
      "database clone",
      "database rename",
      "database set-slug",
      "database checkpoint",
      "database rollback",
      "database audit",
      "database delete",
    ]) {
      expect(workflowPaths).toContain(expected);
    }

    const folderHelp = await runTestCli(["database", "folder-create", "--help"], { failOnConnect: true });
    expect(folderHelp.code, folderHelp.stderr).toBe(0);
    expect(folderHelp.stdout).toContain("MCP tool: database_manage (action: folder_create)");
    expect(folderHelp.stdout).not.toContain("--action");

    const inspectHelp = await runTestCli(["database", "inspect", "--help"], { failOnConnect: true });
    expect(inspectHelp.code, inspectHelp.stderr).toBe(0);
    expect(inspectHelp.stdout).toContain("MCP tool: database_inspect");
  });

  it("handles `database create` forwarding and offline schema-validated --dry-run", async () => {
    const databaseCreate = vi.fn<FlamingoBackend["databaseCreate"]>(async (_auth, input) =>
      makeDatabaseMeta({
        id: input.id ?? "db_created",
        name: input.name ?? "Untitled",
        folderId: input.folderId ?? null,
      }),
    );

    const dry = await runTestCli(
      [
        "database",
        "create",
        "Sprint Board",
        "--template",
        "kanban",
        "--folder",
        "fld_eng",
        "--id",
        "db_sprint",
        "--db",
        "db_ignored",
        "--dry-run",
      ],
      { failOnConnect: true },
    );
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "database create",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "create",
        name: "Sprint Board",
        template: "kanban",
        folderId: "fld_eng",
        id: "db_sprint",
      },
    });

    const dryNoArgs = await runTestCli(["database", "create", "--dry-run"], { failOnConnect: true });
    expect(dryNoArgs.code, dryNoArgs.stderr).toBe(0);
    expect(JSON.parse(dryNoArgs.stdout)).toEqual({
      command: "database create",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "create",
      },
    });

    const created = await runTestCli(
      ["database", "create", "  Sprint Board  ", "--template", "org_1/db_tpl", "--folder", "fld_eng", "--id", "db_sprint"],
      { backend: { databaseCreate } },
    );
    expect(created.code, created.stderr).toBe(0);
    expect(databaseCreate).toHaveBeenCalledTimes(1);
    expect(databaseCreate.mock.calls[0]![1]).toEqual({
      name: "Sprint Board",
      template: "org_1/db_tpl",
      folderId: "fld_eng",
      id: "db_sprint",
    });
    expect(JSON.parse(created.stdout)).toMatchObject({ id: "db_sprint", name: "Sprint Board" });
  });

  it("preserves canonical path and org-subdomain siteUrl in `database create` and `database clone` output", async () => {
    const pathUrl = "https://flamingo.semistrict.com/s/team/sprint-board/";
    const subdomainUrl = "https://team.flamingo.semistrict.com/staging-copy/";

    const databaseCreate = vi.fn<FlamingoBackend["databaseCreate"]>(async () =>
      makeDatabaseMeta({
        id: "db_sprint",
        name: "Sprint Board",
        slug: "sprint-board",
        siteUrl: pathUrl,
      }),
    );
    const created = await runTestCli(["database", "create", "Sprint Board"], {
      backend: { databaseCreate },
    });
    expect(created.code, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({
      id: "db_sprint",
      slug: "sprint-board",
      siteUrl: pathUrl,
    });

    const databaseClone = vi.fn<FlamingoBackend["databaseClone"]>(async (): Promise<ClonedDatabase> => ({
      database: makeDatabaseMeta({
        id: "db_stage",
        name: "Staging Copy",
        slug: "staging-copy",
        siteUrl: subdomainUrl,
      }),
      copied: null,
      partial: false,
    }));
    const cloned = await runTestCli(["database", "clone", "Staging Copy", "--db", "db_sprint"], {
      backend: { databaseClone },
    });
    expect(cloned.code, cloned.stderr).toBe(0);
    expect(JSON.parse(cloned.stdout)).toMatchObject({
      database: {
        id: "db_stage",
        slug: "staging-copy",
        siteUrl: subdomainUrl,
      },
    });
  });

  it("handles `database clone` forwarding (including unfiling with empty --folder) and offline --dry-run", async () => {
    const databaseClone = vi.fn<FlamingoBackend["databaseClone"]>(async (_auth, input): Promise<ClonedDatabase> => ({
      database: makeDatabaseMeta({
        id: input.id ?? "db_cloned",
        name: input.name ?? "Acme Tracker (copy)",
        folderId: input.folderId ?? null,
      }),
      copied: null,
      partial: false,
    }));

    const dryOffline = await runTestCli(["database", "clone", "Staging Copy", "--folder", "fld_2", "--id", "db_stage", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryOffline.code, dryOffline.stderr).toBe(0);
    expect(dryOffline.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryOffline.stdout)).toEqual({
      command: "database clone",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "clone",
        name: "Staging Copy",
        folderId: "fld_2",
        id: "db_stage",
      },
    });

    const dryWithDb = await runTestCli(["database", "clone", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryWithDb.code, dryWithDb.stderr).toBe(0);
    expect(JSON.parse(dryWithDb.stdout)).toEqual({
      command: "database clone",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "clone",
      },
    });

    const cloned = await runTestCli(
      ["database", "clone", "Staging Copy", "--db", "db_1", "--folder", "fld_2", "--id", "db_stage"],
      { backend: { databaseClone } },
    );
    expect(cloned.code, cloned.stderr).toBe(0);
    expect(databaseClone).toHaveBeenCalledTimes(1);
    expect(databaseClone.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      name: "Staging Copy",
      folderId: "fld_2",
      id: "db_stage",
    });

    const unfiled = await runTestCli(["database", "clone", "--db", "db_1", "--folder", ""], {
      backend: { databaseClone },
    });
    expect(unfiled.code, unfiled.stderr).toBe(0);
    expect(databaseClone).toHaveBeenCalledTimes(2);
    expect(databaseClone.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      folderId: null,
    });
  });

  it("handles `database rename` forwarding and offline --dry-run", async () => {
    const databaseRename = vi.fn<FlamingoBackend["databaseRename"]>(async (_auth, input) =>
      makeDatabaseMeta({ id: input.databaseId, name: input.name }),
    );

    const dry = await runTestCli(["database", "rename", "  Q3 Roadmap  ", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "database rename",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "update",
        name: "Q3 Roadmap",
      },
    });

    const renamed = await runTestCli(["database", "rename", "Q3 Roadmap", "--db", "db_1"], {
      backend: { databaseRename },
    });
    expect(renamed.code, renamed.stderr).toBe(0);
    expect(databaseRename).toHaveBeenCalledTimes(1);
    expect(databaseRename.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      name: "Q3 Roadmap",
    });
    expect(JSON.parse(renamed.stdout)).toMatchObject({ id: "db_1", name: "Q3 Roadmap" });
  });

  it("handles `database set-slug` normalization, forwarding, and offline --dry-run", async () => {
    const databaseSetSlug = vi.fn<FlamingoBackend["databaseSetSlug"]>(async (_auth, input) =>
      makeDatabaseMeta({ id: input.databaseId, slug: input.slug }),
    );

    const dry = await runTestCli(["database", "set-slug", "  Product-Hub-2  ", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "database set-slug",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "update",
        slug: "product-hub-2",
      },
    });

    const updated = await runTestCli(["database", "set-slug", "  Product-Hub-2  ", "--db", "db_1"], {
      backend: { databaseSetSlug },
    });
    expect(updated.code, updated.stderr).toBe(0);
    expect(databaseSetSlug).toHaveBeenCalledTimes(1);
    expect(databaseSetSlug.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      slug: "product-hub-2",
    });
    expect(JSON.parse(updated.stdout)).toMatchObject({ id: "db_1", slug: "product-hub-2" });

    const help = await runTestCli(["database", "set-slug", "--help"], { failOnConnect: true });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("308");
  });

  it("handles `database checkpoint` with omitted label, positional [label], --label, and offline --dry-run", async () => {
    const databaseCheckpoint = vi.fn<FlamingoBackend["databaseCheckpoint"]>(
      async (_auth, input): Promise<CheckpointRecord> => ({
        checkpointId: "chk_1",
        bookmark: "bm_1",
        ...(input.label !== undefined ? { label: input.label } : {}),
        createdAt: "2026-06-01T00:00:00.000Z",
      }),
    );

    const dryPos = await runTestCli(["database", "checkpoint", "before-migration", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryPos.code, dryPos.stderr).toBe(0);
    expect(dryPos.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryPos.stdout)).toEqual({
      command: "database checkpoint",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "checkpoint",
        label: "before-migration",
      },
    });

    const dryFlag = await runTestCli(["database", "checkpoint", "--label", "pre-release", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryFlag.code, dryFlag.stderr).toBe(0);
    expect(JSON.parse(dryFlag.stdout)).toEqual({
      command: "database checkpoint",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "checkpoint",
        label: "pre-release",
      },
    });

    const noLabel = await runTestCli(["database", "checkpoint", "--db", "db_1"], {
      backend: { databaseCheckpoint },
    });
    expect(noLabel.code, noLabel.stderr).toBe(0);
    expect(databaseCheckpoint.mock.calls[0]![1]).toEqual({ databaseId: "db_1" });

    const withPos = await runTestCli(["database", "checkpoint", "before rules update", "--db", "db_1"], {
      backend: { databaseCheckpoint },
    });
    expect(withPos.code, withPos.stderr).toBe(0);
    expect(databaseCheckpoint.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      label: "before rules update",
    });

    const withFlag = await runTestCli(["database", "checkpoint", "--label", "nightly", "--db", "db_1"], {
      backend: { databaseCheckpoint },
    });
    expect(withFlag.code, withFlag.stderr).toBe(0);
    expect(databaseCheckpoint.mock.calls[2]![1]).toEqual({
      databaseId: "db_1",
      label: "nightly",
    });
  });

  it("handles `database rollback` DB-before-prompt ordering, confirmation, --force, and offline --dry-run", async () => {
    const databaseRollback = vi.fn<FlamingoBackend["databaseRollback"]>(async (_auth, input) => ({
      restored: true as const,
      checkpointId: input.checkpointId,
      bookmark: "bm_restored",
    }));

    // Missing --db MUST fail before prompting the user.
    const confirmSpy = vi.fn(async () => true);
    const missingDb = await runTestCli(["database", "rollback", "chk_1", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(missingDb.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["database", "rollback", "chk_1", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "database rollback db_1 chk_1", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts cleanly with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["database", "rollback", "chk_1", "--db", "db_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm database rollback db_1 chk_1? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept executes rollback.
    const accepted = await runTestCli(["database", "rollback", "chk_1", "--db", "db_1"], {
      backend: { databaseRollback },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(databaseRollback).toHaveBeenCalledTimes(1);
    expect(databaseRollback.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      checkpointId: "chk_1",
    });

    // --force bypasses prompt.
    const forced = await runTestCli(["database", "rollback", "chk_2", "--db", "db_1", "--force"], {
      backend: { databaseRollback },
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(databaseRollback.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      checkpointId: "chk_2",
    });

    // --dry-run validates offline without prompting or connecting.
    const dry = await runTestCli(["database", "rollback", "chk_1", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "database rollback",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "rollback",
        checkpointId: "chk_1",
      },
    });
  });

  it("handles `database audit` forwarding all filter flags to database_inspect(section='audit_log')", async () => {
    const databaseAuditLog = vi.fn<FlamingoBackend["databaseAuditLog"]>(
      async (): Promise<AuditLogQueryResponse> => ({
        entries: [],
        nextCursor: "cur_next",
      }),
    );

    const res = await runTestCli(
      [
        "database",
        "audit",
        "--db",
        "db_1",
        "--action",
        "rules.apply",
        "--resource-type",
        "rules",
        "--resource-id",
        "rules_v2",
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
      { backend: { databaseAuditLog } },
    );
    expect(res.code, res.stderr).toBe(0);
    expect(databaseAuditLog).toHaveBeenCalledTimes(1);
    expect(databaseAuditLog.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      action: "rules.apply",
      resourceType: "rules",
      resourceId: "rules_v2",
      actorId: "usr_42",
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-02T00:00:00.000Z",
      limit: 25,
      cursor: "cur_1",
    });
    expect(JSON.parse(res.stdout)).toEqual({ entries: [], nextCursor: "cur_next" });

    // Read-only `database audit` rejects --dry-run offline.
    const dryRejected = await runTestCli(["database", "audit", "--db", "db_1", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "'database audit' does not support --dry-run.",
      },
    });
  });

  it("handles `database delete` DB-before-prompt ordering, confirmation, --force, confirmDatabaseId, and offline --dry-run", async () => {
    const databaseDelete = vi.fn<FlamingoBackend["databaseDelete"]>(async (_auth, input) => ({
      deleted: true as const,
      databaseId: input.databaseId,
    }));

    // Missing --db MUST fail before prompting the user.
    const confirmSpy = vi.fn(async () => true);
    const missingDb = await runTestCli(["database", "delete", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(missingDb.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["database", "delete", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "database delete db_1", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts cleanly with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["database", "delete", "--db", "db_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm database delete db_1? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept calls database_manage delete with matching confirmDatabaseId.
    const accepted = await runTestCli(["database", "delete", "--db", "db_1"], {
      backend: { databaseDelete },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(databaseDelete).toHaveBeenCalledTimes(1);
    expect(databaseDelete.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      confirmDatabaseId: "db_1",
    });

    // --force without --confirm fails with INVALID_QUERY and never prompts or connects.
    const forceNoConfirm = await runTestCli(["database", "delete", "--db", "db_target", "--force", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forceNoConfirm.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(forceNoConfirm.transport).not.toHaveBeenCalled();
    expect(JSON.parse(forceNoConfirm.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "Deleting a database with --force also requires --confirm <databaseId>.",
        details: { databaseId: "db_target" },
        hint: "Re-run with --force --confirm db_target to permanently delete this database.",
      },
    });

    // --force with mismatched --confirm fails with INVALID_QUERY and never prompts or connects.
    const forceWrongConfirm = await runTestCli(
      ["database", "delete", "--db", "db_target", "--force", "--confirm", "wrong_id", "--json-errors"],
      {
        failOnConnect: true,
        isInteractive: true,
        confirm: confirmSpy,
      },
    );
    expect(forceWrongConfirm.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(forceWrongConfirm.transport).not.toHaveBeenCalled();
    expect(JSON.parse(forceWrongConfirm.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "--confirm 'wrong_id' does not match target database 'db_target'.",
        details: { databaseId: "db_target", confirm: "wrong_id" },
        hint: "Re-run with --confirm db_target to confirm permanent deletion.",
      },
    });

    // --confirm without --force in non-interactive mode still requires --force.
    const confirmNonInteractiveNoForce = await runTestCli(
      ["database", "delete", "--db", "db_target", "--confirm", "db_target", "--json-errors"],
      {
        failOnConnect: true,
      },
    );
    expect(confirmNonInteractiveNoForce.code).toBe(1);
    expect(confirmNonInteractiveNoForce.transport).not.toHaveBeenCalled();
    expect(JSON.parse(confirmNonInteractiveNoForce.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "database delete db_target", destructive: true },
      },
    });

    // --force with exact matching --confirm bypasses prompt and calls database_manage delete.
    const forced = await runTestCli(
      ["database", "delete", "--db", "db_target", "--force", "--confirm", "db_target"],
      {
        backend: { databaseDelete },
        isInteractive: true,
        confirm: confirmSpy,
      },
    );
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(databaseDelete.mock.calls[1]![1]).toEqual({
      databaseId: "db_target",
      confirmDatabaseId: "db_target",
    });

    // --dry-run validates offline without prompting or connecting (with matching/omitted --confirm and with/without --db).
    const dryWithDb = await runTestCli(["database", "delete", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dryWithDb.code, dryWithDb.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dryWithDb.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryWithDb.stdout)).toEqual({
      command: "database delete",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "delete",
        confirmDatabaseId: "db_1",
      },
    });

    const dryWithConfirmMismatch = await runTestCli(
      ["database", "delete", "--db", "db_1", "--confirm", "wrong_id", "--dry-run", "--json-errors"],
      {
        failOnConnect: true,
        isInteractive: true,
        confirm: confirmSpy,
      },
    );
    expect(dryWithConfirmMismatch.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(JSON.parse(dryWithConfirmMismatch.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { databaseId: "db_1", confirm: "wrong_id" },
      },
    });

    const dryNoDb = await runTestCli(["database", "delete", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dryNoDb.code, dryNoDb.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(JSON.parse(dryNoDb.stdout)).toEqual({
      command: "database delete",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "delete",
      },
    });
  });

  it("rejects invalid names, slugs, limits, labels, and flags with INVALID_QUERY offline", async () => {
    const cases: string[][] = [
      ["database", "create", "   ", "--json-errors"],
      ["database", "create", "a".repeat(65), "--json-errors"],
      ["database", "create", "--template", "   ", "--json-errors"],
      ["database", "create", "--folder", "", "--json-errors"],
      ["database", "create", "--id", "   ", "--json-errors"],
      ["database", "create", "--id", "i".repeat(65), "--json-errors"],
      ["database", "clone", "   ", "--json-errors"],
      ["database", "clone", "a".repeat(65), "--json-errors"],
      ["database", "clone", "--folder", "   ", "--json-errors"],
      ["database", "clone", "--id", "i".repeat(65), "--json-errors"],
      ["database", "rename", "   ", "--json-errors"],
      ["database", "rename", "n".repeat(65), "--json-errors"],
      ["database", "set-slug", "   ", "--json-errors"],
      ["database", "set-slug", "-bad-slug", "--json-errors"],
      ["database", "set-slug", "bad_slug", "--json-errors"],
      ["database", "set-slug", "api", "--json-errors"],
      ["database", "set-slug", "xn--punycode", "--json-errors"],
      ["database", "set-slug", "s".repeat(64), "--json-errors"],
      ["database", "checkpoint", "pos-label", "--label", "flag-label", "--json-errors"],
      ["database", "checkpoint", "   ", "--json-errors"],
      ["database", "checkpoint", "--label", "   ", "--json-errors"],
      ["database", "checkpoint", "l".repeat(129), "--json-errors"],
      ["database", "rollback", "   ", "--json-errors"],
      ["database", "audit", "--limit", "0", "--json-errors"],
      ["database", "audit", "--limit", "101", "--json-errors"],
      ["database", "audit", "--limit", "-5", "--json-errors"],
      ["database", "audit", "--limit", "abc", "--json-errors"],
      ["database", "audit", "--limit", "10.5", "--json-errors"],
      ["database", "audit", "--action", "not.a.real.action", "--json-errors"],
      ["database", "audit", "--resource-type", "invalid-resource", "--json-errors"],
      ["database", "audit", "--resource-id", "   ", "--json-errors"],
      ["database", "audit", "--actor-id", "   ", "--json-errors"],
      ["database", "audit", "--since", "   ", "--json-errors"],
      ["database", "audit", "--until", "   ", "--json-errors"],
      ["database", "audit", "--cursor", "   ", "--json-errors"],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }

    const tooLongSlug = await runTestCli(["database", "set-slug", "s".repeat(MAX_SLUG_LENGTH + 1), "--json-errors"], {
      failOnConnect: true,
    });
    expect(tooLongSlug.code).toBe(1);
    expect(JSON.parse(tooLongSlug.stderr).error.hint).toContain(`1-${MAX_SLUG_LENGTH}`);
  });
});
