import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  type SiteMeta,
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

function makeSiteMeta(overrides: Partial<SiteMeta> = {}): SiteMeta {
  return {
    id: "site_1",
    orgId: "org_1",
    name: "Acme Tracker",
    slug: "acme-tracker",
    ownerId: "usr_1",
    folderId: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("flamingo site lifecycle CLI workflows", () => {
  it("has zero path collisions with flattened `site *` and `site inspect` commands", async () => {
    const paths = CLI_COMMANDS.map((cmd) => cmd.path.join(" "));
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).not.toContain("site manage");

    const serverPaths = SERVER_COMMANDS.map((c) => c.path.join(" "));
    expect(serverPaths).toContain("site update");
    expect(serverPaths).toContain("site folder-create");
    expect(serverPaths).toContain("site folder-rename");
    expect(serverPaths).toContain("site folder-delete");
    expect(serverPaths).toContain("site inspect");

    const workflowPaths = WORKFLOW_COMMANDS.map((c) => c.path.join(" "));
    for (const expected of [
      "site create",
      "site rename",
      "site set-slug",
      "site checkpoint",
      "site rollback",
      "site audit",
      "site delete",
    ]) {
      expect(workflowPaths).toContain(expected);
    }

    const folderHelp = await runTestCli(["site", "folder-create", "--help"], { failOnConnect: true });
    expect(folderHelp.code, folderHelp.stderr).toBe(0);
    expect(folderHelp.stdout).toContain("MCP tool: site_manage (action: folder_create)");
    expect(folderHelp.stdout).not.toContain("--action");

    const inspectHelp = await runTestCli(["site", "inspect", "--help"], { failOnConnect: true });
    expect(inspectHelp.code, inspectHelp.stderr).toBe(0);
    expect(inspectHelp.stdout).toContain("MCP tool: site_inspect");
  });

  it("handles `site create` forwarding and offline schema-validated --dry-run", async () => {
    const siteCreate = vi.fn<FlamingoBackend["siteCreate"]>(async (_auth, input) =>
      makeSiteMeta({
        id: input.id ?? "site_created",
        name: input.name ?? "Untitled",
        folderId: input.folderId ?? null,
      }),
    );

    const dry = await runTestCli(
      [
        "site",
        "create",
        "Sprint Board",
        "--template",
        "board",
        "--folder",
        "fld_eng",
        "--id",
        "site_sprint",
        "--site",
        "site_ignored",
        "--dry-run",
      ],
      { failOnConnect: true },
    );
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "site create",
      toolName: "site_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "create",
        name: "Sprint Board",
        template: "board",
        folderId: "fld_eng",
        id: "site_sprint",
      },
    });

    const dryNoArgs = await runTestCli(["site", "create", "--dry-run"], { failOnConnect: true });
    expect(dryNoArgs.code).toBe(1);
    expect(dryNoArgs.stderr).toContain("Usage:");

    const created = await runTestCli(
      ["site", "create", "  Sprint Board  ", "--template", "board", "--folder", "fld_eng", "--id", "site_sprint"],
      { backend: { siteCreate } },
    );
    expect(created.code, created.stderr).toBe(0);
    expect(siteCreate).toHaveBeenCalledTimes(1);
    expect(siteCreate.mock.calls[0]![1]).toEqual({
      name: "Sprint Board",
      template: "board",
      folderId: "fld_eng",
      id: "site_sprint",
    });
    expect(JSON.parse(created.stdout)).toMatchObject({ id: "site_sprint", name: "Sprint Board" });
  });

  it("preserves canonical siteUrl in `site create` output", async () => {
    const pathUrl = "https://flamingo.semistrict.com/s/team/sprint-board/";

    const siteCreate = vi.fn<FlamingoBackend["siteCreate"]>(async () =>
      makeSiteMeta({
        id: "site_sprint",
        name: "Sprint Board",
        slug: "sprint-board",
        siteUrl: pathUrl,
      }),
    );
    const created = await runTestCli(["site", "create", "Sprint Board"], {
      backend: { siteCreate },
    });
    expect(created.code, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({
      id: "site_sprint",
      slug: "sprint-board",
      siteUrl: pathUrl,
    });
  });

  it("handles `site rename` forwarding and offline --dry-run", async () => {
    const siteUpdate = vi.fn<FlamingoBackend["siteUpdate"]>(async (_auth, input) =>
      makeSiteMeta({ id: input.siteId, name: input.name }),
    );

    const dry = await runTestCli(["site", "rename", "  Q3 Roadmap  ", "--site", "site_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "site rename",
      toolName: "site_manage",
      dryRun: true,
      validated: true,
      input: {
        siteId: "site_1",
        action: "update",
        name: "Q3 Roadmap",
      },
    });

    const renamed = await runTestCli(["site", "rename", "Q3 Roadmap", "--site", "site_1"], {
      backend: { siteUpdate },
    });
    expect(renamed.code, renamed.stderr).toBe(0);
    expect(siteUpdate).toHaveBeenCalledTimes(1);
    expect(siteUpdate.mock.calls[0]![1]).toEqual({
      siteId: "site_1",
      name: "Q3 Roadmap",
    });
    expect(JSON.parse(renamed.stdout)).toMatchObject({ id: "site_1", name: "Q3 Roadmap" });
  });

  it("submits a screenshot with `site set-preview`, and refuses a file no server accepts before connecting", async () => {
    const siteSetPreview = vi.fn<FlamingoBackend["siteSetPreview"]>(async (_auth, { siteId }) => ({
      siteId, width: 1280, height: 800, sizeBytes: 3, updatedAt: "2026-06-01T00:00:00.000Z",
    }));
    const file = join(workDir, "preview.png");
    await writeFile(file, "png");

    const dry = await runTestCli(["site", "set-preview", file, "--site", "site_1", "--dry-run"], { failOnConnect: true });
    expect(dry.code, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ dryRun: true, input: { siteId: "site_1", action: "set_preview", sizeBytes: 3 } });

    const submitted = await runTestCli(["site", "set-preview", file, "--site", "site_1"], { backend: { siteSetPreview } });
    expect(submitted.code, submitted.stderr).toBe(0);
    expect(siteSetPreview.mock.calls[0]![1]).toEqual({ siteId: "site_1", contentBase64: btoa("png") });
    expect(JSON.parse(submitted.stdout)).toMatchObject({ siteId: "site_1", width: 1280 });

    await writeFile(file, Buffer.alloc(2 * 1024 * 1024 + 1));
    const tooLarge = await runTestCli(["site", "set-preview", file, "--site", "site_1", "--json-errors"], { failOnConnect: true });
    expect(tooLarge.code).toBe(1);
    expect(JSON.parse(tooLarge.stderr).error).toMatchObject({ code: "ASSET_TOO_LARGE", hint: expect.stringContaining("--full-page false") });
  });

  it("handles `site set-slug` normalization, forwarding, and offline --dry-run", async () => {
    const siteUpdate = vi.fn<FlamingoBackend["siteUpdate"]>(async (_auth, input) =>
      makeSiteMeta({ id: input.siteId, slug: input.slug }),
    );

    const dry = await runTestCli(["site", "set-slug", "  Product-Hub-2  ", "--site", "site_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "site set-slug",
      toolName: "site_manage",
      dryRun: true,
      validated: true,
      input: {
        siteId: "site_1",
        action: "update",
        slug: "product-hub-2",
      },
    });

    const updated = await runTestCli(["site", "set-slug", "  Product-Hub-2  ", "--site", "site_1"], {
      backend: { siteUpdate },
    });
    expect(updated.code, updated.stderr).toBe(0);
    expect(siteUpdate).toHaveBeenCalledTimes(1);
    expect(siteUpdate.mock.calls[0]![1]).toEqual({
      siteId: "site_1",
      slug: "product-hub-2",
    });
    expect(JSON.parse(updated.stdout)).toMatchObject({ id: "site_1", slug: "product-hub-2" });

    const help = await runTestCli(["site", "set-slug", "--help"], { failOnConnect: true });
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("308");
  });

  it("handles `site checkpoint` with omitted label, positional [label], --label, and offline --dry-run", async () => {
    const siteCheckpoint = vi.fn<FlamingoBackend["siteCheckpoint"]>(
      async (_auth, input): Promise<CheckpointRecord> => ({
        checkpointId: "chk_1",
        bookmark: "bm_1",
        ...(input.label !== undefined ? { label: input.label } : {}),
        createdAt: "2026-06-01T00:00:00.000Z",
      }),
    );

    const dryPos = await runTestCli(["site", "checkpoint", "before-migration", "--site", "site_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryPos.code, dryPos.stderr).toBe(0);
    expect(dryPos.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryPos.stdout)).toEqual({
      command: "site checkpoint",
      toolName: "site_manage",
      dryRun: true,
      validated: true,
      input: {
        siteId: "site_1",
        action: "checkpoint",
        label: "before-migration",
      },
    });

    const dryFlag = await runTestCli(["site", "checkpoint", "--label", "pre-release", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryFlag.code, dryFlag.stderr).toBe(0);
    expect(JSON.parse(dryFlag.stdout)).toEqual({
      command: "site checkpoint",
      toolName: "site_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "checkpoint",
        label: "pre-release",
      },
    });

    const noLabel = await runTestCli(["site", "checkpoint", "--site", "site_1"], {
      backend: { siteCheckpoint },
    });
    expect(noLabel.code, noLabel.stderr).toBe(0);
    expect(siteCheckpoint.mock.calls[0]![1]).toEqual({ siteId: "site_1" });

    const withPos = await runTestCli(["site", "checkpoint", "before rules update", "--site", "site_1"], {
      backend: { siteCheckpoint },
    });
    expect(withPos.code, withPos.stderr).toBe(0);
    expect(siteCheckpoint.mock.calls[1]![1]).toEqual({
      siteId: "site_1",
      label: "before rules update",
    });

    const withFlag = await runTestCli(["site", "checkpoint", "--label", "nightly", "--site", "site_1"], {
      backend: { siteCheckpoint },
    });
    expect(withFlag.code, withFlag.stderr).toBe(0);
    expect(siteCheckpoint.mock.calls[2]![1]).toEqual({
      siteId: "site_1",
      label: "nightly",
    });
  });

  it("handles `site rollback` DB-before-prompt ordering, confirmation, --force, and offline --dry-run", async () => {
    const siteRollback = vi.fn<FlamingoBackend["siteRollback"]>(async (_auth, input) => ({
      restored: true as const,
      checkpointId: input.checkpointId,
      bookmark: "bm_restored",
    }));

    // Missing --site MUST fail before prompting the user.
    const confirmSpy = vi.fn(async () => true);
    const missingDb = await runTestCli(["site", "rollback", "chk_1", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(missingDb.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["site", "rollback", "chk_1", "--site", "site_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "site rollback site_1 chk_1", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts cleanly with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["site", "rollback", "chk_1", "--site", "site_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm site rollback site_1 chk_1? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept executes rollback.
    const accepted = await runTestCli(["site", "rollback", "chk_1", "--site", "site_1"], {
      backend: { siteRollback },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(siteRollback).toHaveBeenCalledTimes(1);
    expect(siteRollback.mock.calls[0]![1]).toEqual({
      siteId: "site_1",
      checkpointId: "chk_1",
    });

    // --force bypasses prompt.
    const forced = await runTestCli(["site", "rollback", "chk_2", "--site", "site_1", "--force"], {
      backend: { siteRollback },
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(siteRollback.mock.calls[1]![1]).toEqual({
      siteId: "site_1",
      checkpointId: "chk_2",
    });

    // --dry-run validates offline without prompting or connecting.
    const dry = await runTestCli(["site", "rollback", "chk_1", "--site", "site_1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dry.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "site rollback",
      toolName: "site_manage",
      dryRun: true,
      validated: true,
      input: {
        siteId: "site_1",
        action: "rollback",
        checkpointId: "chk_1",
      },
    });
  });

  it("handles `site audit` forwarding all filter flags to site_inspect(section='audit_log')", async () => {
    const siteAuditLog = vi.fn<FlamingoBackend["siteAuditLog"]>(
      async (): Promise<AuditLogQueryResponse> => ({
        entries: [],
        nextCursor: "cur_next",
      }),
    );

    const res = await runTestCli(
      [
        "site",
        "audit",
        "--site",
        "site_1",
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
      { backend: { siteAuditLog } },
    );
    expect(res.code, res.stderr).toBe(0);
    expect(siteAuditLog).toHaveBeenCalledTimes(1);
    expect(siteAuditLog.mock.calls[0]![1]).toEqual({
      siteId: "site_1",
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

    // Read-only `site audit` rejects --dry-run offline.
    const dryRejected = await runTestCli(["site", "audit", "--site", "site_1", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "'site audit' does not support --dry-run.",
      },
    });
  });

  it("handles `site delete` DB-before-prompt ordering, confirmation, --force, confirmSiteId, and offline --dry-run", async () => {
    const siteDelete = vi.fn<FlamingoBackend["siteDelete"]>(async (_auth, input) => ({
      deleted: true as const,
      siteId: input.siteId,
    }));

    // Missing --site MUST fail before prompting the user.
    const confirmSpy = vi.fn(async () => true);
    const missingDb = await runTestCli(["site", "delete", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(missingDb.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["site", "delete", "--site", "site_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "site delete site_1", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts cleanly with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["site", "delete", "--site", "site_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm site delete site_1? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept calls site_manage delete with matching confirmSiteId.
    const accepted = await runTestCli(["site", "delete", "--site", "site_1"], {
      backend: { siteDelete },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(siteDelete).toHaveBeenCalledTimes(1);
    expect(siteDelete.mock.calls[0]![1]).toEqual({
      siteId: "site_1",
      confirmSiteId: "site_1",
    });

    // --force without --confirm fails with INVALID_QUERY and never prompts or connects.
    const forceNoConfirm = await runTestCli(["site", "delete", "--site", "site_target", "--force", "--json-errors"], {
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
        message: "Deleting a site with --force also requires --confirm <siteId>.",
        details: { siteId: "site_target" },
        hint: "Re-run with --force --confirm site_target to permanently delete this site.",
      },
    });

    // --force with mismatched --confirm fails with INVALID_QUERY and never prompts or connects.
    const forceWrongConfirm = await runTestCli(
      ["site", "delete", "--site", "site_target", "--force", "--confirm", "wrong_id", "--json-errors"],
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
        message: "--confirm 'wrong_id' does not match target site 'site_target'.",
        details: { siteId: "site_target", confirm: "wrong_id" },
        hint: "Re-run with --confirm site_target to confirm permanent deletion.",
      },
    });

    // --confirm without --force in non-interactive mode still requires --force.
    const confirmNonInteractiveNoForce = await runTestCli(
      ["site", "delete", "--site", "site_target", "--confirm", "site_target", "--json-errors"],
      {
        failOnConnect: true,
      },
    );
    expect(confirmNonInteractiveNoForce.code).toBe(1);
    expect(confirmNonInteractiveNoForce.transport).not.toHaveBeenCalled();
    expect(JSON.parse(confirmNonInteractiveNoForce.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "site delete site_target", destructive: true },
      },
    });

    // --force with exact matching --confirm bypasses prompt and calls site_manage delete.
    const forced = await runTestCli(
      ["site", "delete", "--site", "site_target", "--force", "--confirm", "site_target"],
      {
        backend: { siteDelete },
        isInteractive: true,
        confirm: confirmSpy,
      },
    );
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(siteDelete.mock.calls[1]![1]).toEqual({
      siteId: "site_target",
      confirmSiteId: "site_target",
    });

    // --dry-run validates offline without prompting or connecting (with matching/omitted --confirm and with/without --site).
    const dryWithDb = await runTestCli(["site", "delete", "--site", "site_1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dryWithDb.code, dryWithDb.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dryWithDb.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryWithDb.stdout)).toEqual({
      command: "site delete",
      toolName: "site_manage",
      dryRun: true,
      validated: true,
      input: {
        siteId: "site_1",
        action: "delete",
        confirmSiteId: "site_1",
      },
    });

    const dryWithConfirmMismatch = await runTestCli(
      ["site", "delete", "--site", "site_1", "--confirm", "wrong_id", "--dry-run", "--json-errors"],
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
        details: { siteId: "site_1", confirm: "wrong_id" },
      },
    });

    const dryNoDb = await runTestCli(["site", "delete", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dryNoDb.code, dryNoDb.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(JSON.parse(dryNoDb.stdout)).toEqual({
      command: "site delete",
      toolName: "site_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "delete",
      },
    });
  });

  it("rejects invalid names, slugs, limits, labels, and flags with INVALID_QUERY offline", async () => {
    const cases: string[][] = [
      ["site", "create", "   ", "--json-errors"],
      ["site", "create", "a".repeat(65), "--json-errors"],
      ["site", "create", "--folder", "", "--json-errors"],
      ["site", "create", "--id", "   ", "--json-errors"],
      ["site", "create", "--id", "i".repeat(65), "--json-errors"],
      ["site", "rename", "   ", "--json-errors"],
      ["site", "rename", "n".repeat(65), "--json-errors"],
      ["site", "set-slug", "   ", "--json-errors"],
      ["site", "set-slug", "-bad-slug", "--json-errors"],
      ["site", "set-slug", "bad_slug", "--json-errors"],
      ["site", "set-slug", "api", "--json-errors"],
      ["site", "set-slug", "xn--punycode", "--json-errors"],
      ["site", "set-slug", "s".repeat(64), "--json-errors"],
      ["site", "checkpoint", "pos-label", "--label", "flag-label", "--json-errors"],
      ["site", "checkpoint", "   ", "--json-errors"],
      ["site", "checkpoint", "--label", "   ", "--json-errors"],
      ["site", "checkpoint", "l".repeat(129), "--json-errors"],
      ["site", "rollback", "   ", "--json-errors"],
      ["site", "audit", "--limit", "0", "--json-errors"],
      ["site", "audit", "--limit", "101", "--json-errors"],
      ["site", "audit", "--limit", "-5", "--json-errors"],
      ["site", "audit", "--limit", "abc", "--json-errors"],
      ["site", "audit", "--limit", "10.5", "--json-errors"],
      ["site", "audit", "--action", "not.a.real.action", "--json-errors"],
      ["site", "audit", "--resource-type", "invalid-resource", "--json-errors"],
      ["site", "audit", "--resource-id", "   ", "--json-errors"],
      ["site", "audit", "--actor-id", "   ", "--json-errors"],
      ["site", "audit", "--since", "   ", "--json-errors"],
      ["site", "audit", "--until", "   ", "--json-errors"],
      ["site", "audit", "--cursor", "   ", "--json-errors"],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }

    const tooLongSlug = await runTestCli(["site", "set-slug", "s".repeat(MAX_SLUG_LENGTH + 1), "--json-errors"], {
      failOnConnect: true,
    });
    expect(tooLongSlug.code).toBe(1);
    expect(JSON.parse(tooLongSlug.stderr).error.hint).toContain(`1-${MAX_SLUG_LENGTH}`);
  });
});
