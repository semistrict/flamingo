import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { parseRules } from "@flamingo/core";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import type { ActiveRulesBundle, RulesTestResult, SecurityAuditReport } from "@flamingo/protocol";
import { CLI_COMMANDS, runCli } from "./cli.ts";
import { SERVER_COMMANDS } from "./commands/server-commands.ts";
import { WORKFLOW_COMMANDS } from "./commands/workflows.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-rr-wf-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-rr-wf-work-"));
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

describe("flamingo rules & roles CLI workflows", () => {
  it("has zero path collisions with flattened `rules *` server commands and existing rules workflows", async () => {
    const paths = CLI_COMMANDS.map((cmd) => cmd.path.join(" "));
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths).not.toContain("rules inspect");
    expect(paths).not.toContain("rules manage");

    const serverPaths = SERVER_COMMANDS.map((c) => c.path.join(" "));
    expect(serverPaths).toContain("rules plan");
    expect(serverPaths).toContain("rules apply");
    // Shadowed by richer native workflows (`rules status`, `roles list`, `roles set` / `roles revoke`)
    expect(serverPaths).not.toContain("rules get");
    expect(serverPaths).not.toContain("rules roles");
    expect(serverPaths).not.toContain("rules set-roles");

    const workflowPaths = WORKFLOW_COMMANDS.map((c) => c.path.join(" "));
    for (const expected of [
      "rules pull",
      "rules push",
      "rules fmt",
      "rules status",
      "rules audit",
      "rules test",
      "roles list",
      "roles set",
      "roles revoke",
    ]) {
      expect(workflowPaths).toContain(expected);
    }

    const planHelp = await runTestCli(["rules", "plan", "--help"], { failOnConnect: true });
    expect(planHelp.code, planHelp.stderr).toBe(0);
    expect(planHelp.stdout).toContain("MCP tool: rules_inspect (action: plan)");

    const applyHelp = await runTestCli(["rules", "apply", "--help"], { failOnConnect: true });
    expect(applyHelp.code, applyHelp.stderr).toBe(0);
    expect(applyHelp.stdout).toContain("MCP tool: rules_manage (action: apply)");
  });

  it("handles `rules status` via rules_inspect(action='get') and rejects --dry-run offline", async () => {
    const sampleRules = "match /tasks/{id} {\n  allow read: if request.auth != null;\n}\n";
    const activeBundle: ActiveRulesBundle = {
      version: 4,
      rules: sampleRules,
      ast: parseRules(sampleRules),
      indexes: [],
      indexedFields: [{ match: "tasks/{id}", fields: ["status"] }],
      fullTextFields: [],
      vectorFields: [],
    };
    const rulesGet = vi.fn<FlamingoBackend["rulesGet"]>(async () => activeBundle);

    const res = await runTestCli(["rules", "status", "--db", "db_1"], {
      backend: { rulesGet },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(rulesGet).toHaveBeenCalledTimes(1);
    expect(rulesGet.mock.calls[0]![1]).toEqual({ databaseId: "db_1" });
    expect(JSON.parse(res.stdout)).toEqual(activeBundle);

    const dryRejected = await runTestCli(["rules", "status", "--db", "db_1", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "'rules status' does not support --dry-run.",
      },
    });
  });

  it("handles `rules audit` via rules_inspect(action='audit'), returning exit 0 on pass and exit 1 on fail", async () => {
    const passReport: SecurityAuditReport = {
      version: "1.0.0",
      state: "pass",
      checks: [{ id: "compile", title: "Rules compile cleanly", state: "pass" }],
    };
    const failReport: SecurityAuditReport = {
      version: "1.0.0",
      state: "fail",
      checks: [{ id: "open_write", title: "Overly broad write", state: "fail" }],
    };
    const securityAudit = vi
      .fn<FlamingoBackend["securityAudit"]>()
      .mockResolvedValueOnce(passReport)
      .mockResolvedValueOnce(failReport);

    const passed = await runTestCli(["rules", "audit", "--db", "db_1"], {
      backend: { securityAudit },
    });
    expect(passed.code, passed.stderr).toBe(0);
    expect(securityAudit.mock.calls[0]![1]).toEqual({ databaseId: "db_1" });
    expect(JSON.parse(passed.stdout)).toEqual(passReport);

    const failed = await runTestCli(["rules", "audit", "--db", "db_1"], {
      backend: { securityAudit },
    });
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.stdout)).toEqual(failReport);

    const dryRejected = await runTestCli(["rules", "audit", "--db", "db_1", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "'rules audit' does not support --dry-run.",
      },
    });
  });

  it("handles `rules test <method> <path>` with draft --rules files, inline JSON and @file options", async () => {
    const testResult: RulesTestResult = {
      allowed: true,
      bypass: null,
      evaluations: [{ match: "/tasks/{taskId}", methods: ["update"], result: true }],
      diagnostics: [],
    };
    const rulesTest = vi.fn<FlamingoBackend["rulesTest"]>(async () => testResult);

    // Minimal invocation against active rules
    const simple = await runTestCli(["rules", "test", "get", "tasks/t_1", "--db", "db_1"], {
      backend: { rulesTest },
    });
    expect(simple.code, simple.stderr).toBe(0);
    expect(rulesTest).toHaveBeenCalledTimes(1);
    expect(rulesTest.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      method: "get",
      path: "tasks/t_1",
    });
    expect(JSON.parse(simple.stdout)).toEqual(testResult);

    // Draft .rules file + inline JSON --auth, --resource, --data
    const draftSource = "match /tasks/{id} {\n  allow update: if request.auth.uid == resource.data.owner;\n}\n";
    const draftPath = join(workDir, "draft.rules");
    await writeFile(draftPath, draftSource, "utf8");

    const withDraftAndInline = await runTestCli(
      [
        "rules",
        "test",
        "update",
        "tasks/t_1",
        "--db",
        "db_1",
        "--rules",
        draftPath,
        "--auth",
        JSON.stringify({ uid: "usr_alice", roles: ["editor"], teams: ["eng"] }),
        "--resource",
        JSON.stringify({ data: { owner: "usr_alice", status: "open" }, ownerId: "usr_alice" }),
        "--data",
        JSON.stringify({ owner: "usr_alice", status: "done" }),
      ],
      { backend: { rulesTest } },
    );
    expect(withDraftAndInline.code, withDraftAndInline.stderr).toBe(0);
    expect(rulesTest).toHaveBeenCalledTimes(2);
    expect(rulesTest.mock.calls[1]![1]).toMatchObject({
      databaseId: "db_1",
      method: "update",
      path: "tasks/t_1",
      rules: draftSource,
      auth: {
        principalType: "user",
        uid: "usr_alice",
        roles: ["editor"],
        teams: ["eng"],
        claims: {},
        session: null,
      },
      resource: {
        data: { owner: "usr_alice", status: "open" },
        ownerId: "usr_alice",
      },
      requestData: {
        owner: "usr_alice",
        status: "done",
      },
    });

    // Draft .json AST file + @file JSON options (resolved relative to cwd) + null --resource
    const ast = parseRules("match /notes/{id} {\n  allow create: if request.auth != null;\n}\n");
    await writeFile(join(workDir, "draft.json"), JSON.stringify(ast), "utf8");
    await writeFile(join(workDir, "auth.json"), JSON.stringify({ uid: "agt_1", principalType: "agent" }), "utf8");
    await writeFile(join(workDir, "data.json"), JSON.stringify({ body: "hello" }), "utf8");

    const withFiles = await runTestCli(
      [
        "rules",
        "test",
        "create",
        "notes/n_1",
        "--db",
        "db_1",
        "--rules",
        "draft.json",
        "--auth",
        "@auth.json",
        "--resource",
        "null",
        "--data",
        "@data.json",
      ],
      { backend: { rulesTest } },
    );
    expect(withFiles.code, withFiles.stderr).toBe(0);
    expect(rulesTest).toHaveBeenCalledTimes(3);
    expect(rulesTest.mock.calls[2]![1]).toMatchObject({
      databaseId: "db_1",
      method: "create",
      path: "notes/n_1",
      auth: {
        principalType: "agent",
        uid: "agt_1",
      },
      resource: null,
      requestData: { body: "hello" },
    });
    expect(rulesTest.mock.calls[2]![1].rules).toContain("match /notes/{id}");

    // Read-only `rules test` rejects --dry-run offline
    const dryRejected = await runTestCli(["rules", "test", "get", "tasks/t_1", "--db", "db_1", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "'rules test' does not support --dry-run.",
      },
    });
  });

  it("rejects invalid `rules test` methods, paths, files, and JSON options offline with INVALID_QUERY", async () => {
    const dirPath = join(workDir, "rules-dir");
    await mkdir(dirPath, { recursive: true });
    await writeFile(join(workDir, "bad-ast.json"), JSON.stringify({ matches: "not-an-array" }), "utf8");
    await writeFile(join(workDir, "bad.json"), "{not valid json", "utf8");

    const cases: string[][] = [
      ["rules", "test", "bogus", "tasks/t_1", "--json-errors"],
      ["rules", "test", "read", "tasks/t_1", "--json-errors"],
      ["rules", "test", "write", "tasks/t_1", "--json-errors"],
      ["rules", "test", "   ", "tasks/t_1", "--json-errors"],
      ["rules", "test", "get", "   ", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--rules", "   ", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--rules", "missing.rules", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--rules", dirPath, "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--rules", "bad-ast.json", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--auth", "{bad json", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--auth", "@missing.json", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--auth", "@bad.json", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--auth", "@", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--auth", "[]", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--auth", "null", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--auth", "{}", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--auth", JSON.stringify({ uid: "u1", principalType: "alien" }), "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--resource", "{bad json", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--resource", "[]", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--resource", JSON.stringify({ ownerId: "u1" }), "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--data", "{bad json", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--data", "123", "--json-errors"],
      ["rules", "test", "get", "tasks/t_1", "--data", "@missing.json", "--json-errors"],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }

    // Invalid .json AST (syntax error and schema validation failure) produce distinct parse/validation errors.
    const badJsonRules = await runTestCli(
      ["rules", "test", "get", "tasks/t_1", "--rules", "bad.json", "--json-errors"],
      { failOnConnect: true },
    );
    expect(badJsonRules.code).toBe(1);
    expect(badJsonRules.transport).not.toHaveBeenCalled();
    expect(JSON.parse(badJsonRules.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: expect.stringContaining("Invalid rules JSON AST in '--rules' file 'bad.json'"),
        details: { option: "--rules", path: "bad.json" },
        hint: "Provide a valid Security Rules .rules file or a valid rules JSON AST (.json).",
      },
    });

    const badAstRules = await runTestCli(
      ["rules", "test", "get", "tasks/t_1", "--rules", "bad-ast.json", "--json-errors"],
      { failOnConnect: true },
    );
    expect(badAstRules.code).toBe(1);
    expect(badAstRules.transport).not.toHaveBeenCalled();
    const badAstBody = JSON.parse(badAstRules.stderr) as {
      error: { code: string; message: string; details: { option: string; path: string; issues: unknown[] }; hint: string };
    };
    expect(badAstBody.error).toMatchObject({
      code: "INVALID_QUERY",
      message: expect.stringContaining("Invalid rules JSON AST in '--rules' file 'bad-ast.json'"),
      details: { option: "--rules", path: "bad-ast.json" },
      hint: "Provide a valid Security Rules .rules file or a valid rules JSON AST (.json).",
    });
    expect(badAstBody.error.details.issues.length).toBeGreaterThan(0);

    // Reject multiple stdin ('-') flags offline with INVALID_QUERY.
    const multiStdin = await runTestCli(
      ["rules", "test", "update", "tasks/t1", "--auth", "-", "--data", "-", "--json-errors"],
      { failOnConnect: true },
    );
    expect(multiStdin.code).toBe(1);
    expect(multiStdin.transport).not.toHaveBeenCalled();
    expect(JSON.parse(multiStdin.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "At most one option (--auth, --resource, or --data) may read from stdin ('-').",
        details: { options: ["--auth", "--data"] },
        hint: "Pass inline JSON or @<file> for the other options.",
      },
    });

    const help = await runTestCli(["rules", "test", "--help"], { failOnConnect: true });
    expect(help.code, help.stderr).toBe(0);
    expect(help.stdout).toMatch(/--auth[\s\S]*or - for stdin/);
    expect(help.stdout).toMatch(/--resource[\s\S]*or - for stdin/);
    expect(help.stdout).toMatch(/--data[\s\S]*or - for stdin/);
  });

  it("handles `roles list` via rules_inspect(action='roles') and rejects --dry-run offline", async () => {
    const rolesPayload = {
      roles: [
        { principalId: "usr_alice", roles: ["owner"] },
        { principalId: "team:engineering", roles: ["editor", "reviewer"] },
      ],
    };
    const rolesList = vi.fn<FlamingoBackend["rolesList"]>(async () => rolesPayload);

    const res = await runTestCli(["roles", "list", "--db", "db_1"], {
      backend: { rolesList },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(rolesList).toHaveBeenCalledTimes(1);
    expect(rolesList.mock.calls[0]![1]).toEqual({ databaseId: "db_1" });
    expect(JSON.parse(res.stdout)).toEqual(rolesPayload);

    const dryRejected = await runTestCli(["roles", "list", "--db", "db_1", "--dry-run", "--json-errors"], {
      failOnConnect: true,
    });
    expect(dryRejected.code).toBe(1);
    expect(dryRejected.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryRejected.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        message: "'roles list' does not support --dry-run.",
      },
    });
  });

  it("handles `roles set` comma-separated/variadic role parsing, forwarding, offline --dry-run, and validation", async () => {
    const rolesSet = vi.fn<FlamingoBackend["rolesSet"]>(async (_auth, input) => ({
      principalId: input.principalId,
      roles: input.roles,
    }));

    // Offline --dry-run with --db
    const dryWithDb = await runTestCli(["roles", "set", "usr_alice", "editor,reviewer", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryWithDb.code, dryWithDb.stderr).toBe(0);
    expect(dryWithDb.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryWithDb.stdout)).toEqual({
      command: "roles set",
      toolName: "rules_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "set_roles",
        principalId: "usr_alice",
        roles: ["editor", "reviewer"],
      },
    });

    // Offline --dry-run without --db omits placeholder databaseId
    const dryNoDb = await runTestCli(["roles", "set", "team:eng", "owner, editor, editor", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryNoDb.code, dryNoDb.stderr).toBe(0);
    expect(dryNoDb.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryNoDb.stdout)).toEqual({
      command: "roles set",
      toolName: "rules_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "set_roles",
        principalId: "team:eng",
        roles: ["owner", "editor"],
      },
    });

    // Live call with comma-separated roles
    const commaRes = await runTestCli(["roles", "set", "usr_alice", "editor, reviewer", "--db", "db_1"], {
      backend: { rolesSet },
    });
    expect(commaRes.code, commaRes.stderr).toBe(0);
    expect(rolesSet).toHaveBeenCalledTimes(1);
    expect(rolesSet.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      principalId: "usr_alice",
      roles: ["editor", "reviewer"],
    });
    expect(JSON.parse(commaRes.stdout)).toEqual({
      principalId: "usr_alice",
      roles: ["editor", "reviewer"],
    });

    // Live call with multiple positional role arguments
    const multiPosRes = await runTestCli(["roles", "set", "agt_bot", "owner", "reviewer", "--db", "db_1"], {
      backend: { rolesSet },
    });
    expect(multiPosRes.code, multiPosRes.stderr).toBe(0);
    expect(rolesSet).toHaveBeenCalledTimes(2);
    expect(rolesSet.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      principalId: "agt_bot",
      roles: ["owner", "reviewer"],
    });

    // Offline validation failures
    const badCases: string[][] = [
      ["roles", "set", "   ", "editor", "--json-errors"],
      ["roles", "set", "usr_alice", "", "--json-errors"],
      ["roles", "set", "usr_alice", "   ", "--json-errors"],
      ["roles", "set", "usr_alice", ",", "--json-errors"],
      ["roles", "set", "usr_alice", "editor,", "--json-errors"],
      ["roles", "set", "usr_alice", ",editor", "--json-errors"],
      ["roles", "set", "usr_alice", "editor,,reviewer", "--json-errors"],
    ];
    for (const argv of badCases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }
  });

  it("handles `roles revoke` DB-before-prompt ordering, confirmation, --force, and offline --dry-run", async () => {
    const rolesSet = vi.fn<FlamingoBackend["rolesSet"]>(async (_auth, input) => ({
      principalId: input.principalId,
      roles: input.roles,
    }));

    // Blank principalId fails offline before prompting or connecting.
    const confirmSpy = vi.fn(async () => true);
    const blankPrincipal = await runTestCli(["roles", "revoke", "   ", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(blankPrincipal.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(JSON.parse(blankPrincipal.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });

    // Missing --db MUST fail BEFORE prompting the user.
    const missingDb = await runTestCli(["roles", "revoke", "usr_alice", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(missingDb.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(missingDb.transport).not.toHaveBeenCalled();

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["roles", "revoke", "usr_alice", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "roles revoke db_1 usr_alice", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts cleanly with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["roles", "revoke", "usr_alice", "--db", "db_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm roles revoke db_1 usr_alice? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept calls rules_manage set_roles with roles: [].
    const accepted = await runTestCli(["roles", "revoke", "usr_alice", "--db", "db_1"], {
      backend: { rolesSet },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(rolesSet).toHaveBeenCalledTimes(1);
    expect(rolesSet.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      principalId: "usr_alice",
      roles: [],
    });
    expect(JSON.parse(accepted.stdout)).toEqual({
      principalId: "usr_alice",
      roles: [],
    });

    // --force skips interactive prompt and executes revoke.
    const forced = await runTestCli(["roles", "revoke", "team:eng", "--db", "db_1", "--force"], {
      backend: { rolesSet },
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(rolesSet).toHaveBeenCalledTimes(2);
    expect(rolesSet.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      principalId: "team:eng",
      roles: [],
    });

    // --dry-run validates offline without prompting or connecting (with and without --db).
    const dryWithDb = await runTestCli(["roles", "revoke", "usr_alice", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dryWithDb.code, dryWithDb.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dryWithDb.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryWithDb.stdout)).toEqual({
      command: "roles revoke",
      toolName: "rules_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "set_roles",
        principalId: "usr_alice",
        roles: [],
      },
    });

    const dryNoDb = await runTestCli(["roles", "revoke", "usr_alice", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dryNoDb.code, dryNoDb.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(JSON.parse(dryNoDb.stdout)).toEqual({
      command: "roles revoke",
      toolName: "rules_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "set_roles",
        principalId: "usr_alice",
        roles: [],
      },
    });
  });
});
