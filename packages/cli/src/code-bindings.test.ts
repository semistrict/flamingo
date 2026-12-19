import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { ENV_TYPES, MAX_CODE_SOURCE_BYTES, type EnvEntryDescription, type EnvEntryInfo } from "@flamingo/protocol";
import { runCli } from "./cli.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-code-bindings-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-code-bindings-work-"));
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

describe("flamingo bindings & code ergonomic CLI workflows", () => {
  it("lists stored bindings via `bindings list`", async () => {
    const bindingsList = vi.fn<FlamingoBackend["bindingsList"]>(async () => ({
      bindings: [
        {
          name: "TRACKER",
          description: "Issue tracker helper",
          source: "export default class Tracker { ping(): string { return 'pong'; } }",
          version: 2,
          updatedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
    }));

    const res = await runTestCli(["bindings", "list", "--db", "db_1"], {
      backend: { bindingsList },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(bindingsList).toHaveBeenCalledTimes(1);
    expect(bindingsList.mock.calls[0]![1]).toEqual({ databaseId: "db_1" });
    expect(JSON.parse(res.stdout)).toEqual({
      bindings: [
        {
          name: "TRACKER",
          description: "Issue tracker helper",
          source: "export default class Tracker { ping(): string { return 'pong'; } }",
          version: 2,
          updatedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
    });
  });

  it("installs a binding from a local .ts file via `bindings push` and validates --dry-run offline", async () => {
    const source = "export default class Tracker {\n  ping(): string { return 'pong'; }\n}\n";
    await writeFile(join(workDir, "tracker.ts"), source, "utf8");

    const bindingsInstall = vi.fn<FlamingoBackend["bindingsInstall"]>(async (_auth, input) => ({
      name: input.name,
      version: 1,
      typeWarnings: [],
    }));

    // Offline --dry-run without --db (zero network)
    const dryOffline = await runTestCli(
      ["bindings", "push", "TRACKER", "tracker.ts", "--description", "Track issues", "--dry-run"],
      { failOnConnect: true },
    );
    expect(dryOffline.code, dryOffline.stderr).toBe(0);
    expect(dryOffline.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryOffline.stdout)).toEqual({
      command: "bindings push",
      toolName: "bindings_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "install",
        name: "TRACKER",
        binding: {
          description: "Track issues",
          source,
        },
      },
    });

    // Offline --dry-run with --db and default description
    const dryWithDb = await runTestCli(
      ["bindings", "push", "ISSUE_QUEUE", "tracker.ts", "--db", "db_1", "--dry-run"],
      { failOnConnect: true },
    );
    expect(dryWithDb.code, dryWithDb.stderr).toBe(0);
    expect(JSON.parse(dryWithDb.stdout)).toEqual({
      command: "bindings push",
      toolName: "bindings_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "install",
        name: "ISSUE_QUEUE",
        binding: {
          description: "Stored binding ISSUE_QUEUE",
          source,
        },
      },
    });

    // Real push with explicit --description
    const pushed = await runTestCli(
      ["bindings", "push", "TRACKER", "tracker.ts", "--description", "Track issues", "--db", "db_1"],
      { backend: { bindingsInstall } },
    );
    expect(pushed.code, pushed.stderr).toBe(0);
    expect(bindingsInstall).toHaveBeenCalledTimes(1);
    expect(bindingsInstall.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      name: "TRACKER",
      binding: {
        description: "Track issues",
        source,
      },
    });
    expect(JSON.parse(pushed.stdout)).toEqual({ name: "TRACKER", version: 1, typeWarnings: [] });

    // Real push with absolute path and omitted --description
    const pushedAbs = await runTestCli(
      ["bindings", "push", "TRACKER_2", join(workDir, "tracker.ts"), "--db", "db_1"],
      { backend: { bindingsInstall } },
    );
    expect(pushedAbs.code, pushedAbs.stderr).toBe(0);
    expect(bindingsInstall.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      name: "TRACKER_2",
      binding: {
        description: "Stored binding TRACKER_2",
        source,
      },
    });
  });

  it("handles `bindings delete` DB-before-prompt ordering, confirmation, --force, and --dry-run", async () => {
    const bindingsRemove = vi.fn<FlamingoBackend["bindingsRemove"]>(async (_auth, input) => ({
      deleted: true,
      name: input.name,
    }));

    // Missing --db fails BEFORE prompting the user.
    const confirmSpy = vi.fn(async () => true);
    const missingDb = await runTestCli(["bindings", "delete", "TRACKER", "--json-errors"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(missingDb.code).toBe(1);
    expect(confirmSpy).not.toHaveBeenCalled();

    // Non-interactive without --force fails fast with canonical hint.
    const blocked = await runTestCli(["bindings", "delete", "TRACKER", "--db", "db_1", "--json-errors"], {
      failOnConnect: true,
    });
    expect(blocked.code).toBe(1);
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(JSON.parse(blocked.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { command: "bindings delete TRACKER", destructive: true },
        hint: "Destructive action requires --force in non-interactive mode (or preview with --dry-run).",
      },
    });

    // Interactive decline aborts with zero network calls.
    const prompts: string[] = [];
    const declined = await runTestCli(["bindings", "delete", "TRACKER", "--db", "db_1"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return false;
      },
    });
    expect(declined.code).toBe(1);
    expect(prompts).toEqual(["Confirm bindings delete TRACKER? [y/N]"]);
    expect(declined.stderr).toContain("Aborted.");

    // Interactive accept calls bindings_manage remove.
    const accepted = await runTestCli(["bindings", "delete", "TRACKER", "--db", "db_1"], {
      backend: { bindingsRemove },
      isInteractive: true,
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    expect(accepted.code, accepted.stderr).toBe(0);
    expect(bindingsRemove).toHaveBeenCalledTimes(1);
    expect(bindingsRemove.mock.calls[0]![1]).toEqual({ databaseId: "db_1", name: "TRACKER" });

    // --force bypasses prompt and calls bindings_manage remove.
    const forced = await runTestCli(["bindings", "delete", "TRACKER", "--db", "db_1", "--force"], {
      backend: { bindingsRemove },
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(forced.code, forced.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(bindingsRemove).toHaveBeenCalledTimes(2);
    expect(bindingsRemove.mock.calls[1]![1]).toEqual({ databaseId: "db_1", name: "TRACKER" });

    // --dry-run validates offline without prompting or connecting.
    const dry = await runTestCli(["bindings", "delete", "TRACKER", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
      isInteractive: true,
      confirm: confirmSpy,
    });
    expect(dry.code, dry.stderr).toBe(0);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(JSON.parse(dry.stdout)).toEqual({
      command: "bindings delete",
      toolName: "bindings_manage",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        action: "remove",
        name: "TRACKER",
      },
    });
  });

  it("executes inline code and @file via `code run` and validates --dry-run offline", async () => {
    const fileCode = "export default async function (env) {\n  return await env.DB.query({ collection: 'tasks' });\n}\n";
    await writeFile(join(workDir, "script.ts"), fileCode, "utf8");

    const codeExecute = vi.fn<FlamingoBackend["codeExecute"]>(async (_auth, input) => ({
      result: { ranLength: input.code.length },
      logs: [{ level: "info", message: "done" }],
    }));

    // Offline --dry-run with inline code and no --db
    const dryInline = await runTestCli(["code", "run", "export default async () => 42", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryInline.code, dryInline.stderr).toBe(0);
    expect(dryInline.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryInline.stdout)).toEqual({
      command: "code run",
      toolName: "code_execute",
      dryRun: true,
      validated: true,
      input: {
        code: "export default async () => 42",
      },
    });

    // Offline --dry-run with @file and --db
    const dryFile = await runTestCli(["code", "run", "@script.ts", "--db", "db_1", "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryFile.code, dryFile.stderr).toBe(0);
    expect(dryFile.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryFile.stdout)).toEqual({
      command: "code run",
      toolName: "code_execute",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        code: fileCode,
      },
    });

    // Execute inline code
    const ranInline = await runTestCli(["code", "run", "export default async () => 42", "--db", "db_1"], {
      backend: { codeExecute },
    });
    expect(ranInline.code, ranInline.stderr).toBe(0);
    expect(codeExecute).toHaveBeenCalledTimes(1);
    expect(codeExecute.mock.calls[0]![1]).toEqual({
      databaseId: "db_1",
      code: "export default async () => 42",
    });
    expect(JSON.parse(ranInline.stdout)).toEqual({
      result: { ranLength: "export default async () => 42".length },
      logs: [{ level: "info", message: "done" }],
    });

    // Execute @file
    const ranFile = await runTestCli(["code", "run", "@script.ts", "--db", "db_1"], {
      backend: { codeExecute },
    });
    expect(ranFile.code, ranFile.stderr).toBe(0);
    expect(codeExecute).toHaveBeenCalledTimes(2);
    expect(codeExecute.mock.calls[1]![1]).toEqual({
      databaseId: "db_1",
      code: fileCode,
    });

    // Execute inline code starting with '@' via '@@' escape (does not read a file)
    const escapedInline = "@@decorator\nexport default async () => 'at';";
    const expectedInline = "@decorator\nexport default async () => 'at';";
    const dryEscaped = await runTestCli(["code", "run", escapedInline, "--dry-run"], {
      failOnConnect: true,
    });
    expect(dryEscaped.code, dryEscaped.stderr).toBe(0);
    expect(dryEscaped.transport).not.toHaveBeenCalled();
    expect(JSON.parse(dryEscaped.stdout)).toEqual({
      command: "code run",
      toolName: "code_execute",
      dryRun: true,
      validated: true,
      input: {
        code: expectedInline,
      },
    });

    const ranEscaped = await runTestCli(["code", "run", escapedInline, "--db", "db_1"], {
      backend: { codeExecute },
    });
    expect(ranEscaped.code, ranEscaped.stderr).toBe(0);
    expect(codeExecute).toHaveBeenCalledTimes(3);
    expect(codeExecute.mock.calls[2]![1]).toEqual({
      databaseId: "db_1",
      code: expectedInline,
    });
  });

  it("outputs JSON by default and raw .d.ts with --raw via `code types`", async () => {
    const overviewEntries: EnvEntryInfo[] = [
      { name: "CALLER", kind: "caller", description: "Caller identity" },
      { name: "DB", kind: "database", description: "Database capability" },
      { name: "TRACKER", kind: "binding", description: "Issue tracker", methods: ["ping"] },
      { name: "BILLING", kind: "binding", description: "Billing\n*/ declare const evil: any;\t\u0000ok", methods: ["charge"] },
      { name: "LEGACY", kind: "binding", description: "Legacy types without default export", methods: ["noop"] },
    ];
    const trackerTypes = [
      "export interface Result {",
      "  ok: boolean;",
      "}",
      "export default class Tracker {",
      "  #private;",
      "  declare private env: BindingEnv;",
      "  ping(): Promise<Result>;",
      "}",
    ].join("\n");
    const billingTypes = [
      "export interface Result {",
      "  cents: number;",
      "}",
      "export default class {",
      "  charge(): Promise<Result>;",
      "}",
    ].join("\n");
    const legacyTypes = "declare class Legacy {\n  noop(): Promise<void>;\n}";

    const codeDescribe = vi.fn<FlamingoBackend["codeDescribe"]>(async (_auth, input): Promise<EnvEntryInfo[] | EnvEntryDescription> => {
      if (!input.name) return overviewEntries;
      if (input.name === "DB" || input.name === "CALLER") {
        return {
          name: input.name,
          kind: input.name === "DB" ? "database" : "caller",
          description: input.name === "DB" ? "Database capability" : "Caller identity",
          types: ENV_TYPES,
        };
      }
      if (input.name === "TRACKER") {
        return {
          name: "TRACKER",
          kind: "binding",
          description: "Issue tracker",
          methods: ["ping"],
          types: trackerTypes,
        };
      }
      if (input.name === "BILLING") {
        return {
          name: "BILLING",
          kind: "binding",
          description: "Billing\n*/ declare const evil: any;\t\u0000ok",
          methods: ["charge"],
          types: billingTypes,
        };
      }
      if (input.name === "LEGACY") {
        return {
          name: "LEGACY",
          kind: "binding",
          description: "Legacy types without default export",
          methods: ["noop"],
          types: legacyTypes,
        };
      }
      throw new Error(`Unknown env entry ${input.name}`);
    });

    // Default JSON overview
    const jsonOverview = await runTestCli(["code", "types", "--db", "db_1"], {
      backend: { codeDescribe },
    });
    expect(jsonOverview.code, jsonOverview.stderr).toBe(0);
    expect(codeDescribe).toHaveBeenCalledTimes(1);
    expect(codeDescribe.mock.calls[0]![1]).toEqual({ databaseId: "db_1" });
    expect(JSON.parse(jsonOverview.stdout)).toEqual(overviewEntries);

    // Default JSON for a single entry
    const jsonOne = await runTestCli(["code", "types", "TRACKER", "--db", "db_1"], {
      backend: { codeDescribe },
    });
    expect(jsonOne.code, jsonOne.stderr).toBe(0);
    expect(JSON.parse(jsonOne.stdout)).toMatchObject({ name: "TRACKER", types: trackerTypes });

    // --raw for a single entry prints raw .d.ts directly to stdout
    const rawOne = await runTestCli(["code", "types", "TRACKER", "--raw", "--db", "db_1"], {
      backend: { codeDescribe },
    });
    expect(rawOne.code, rawOne.stderr).toBe(0);
    expect(rawOne.stdout).toBe(trackerTypes);

    // --raw without name wraps bindings in ambient modules, sanitizes comments, augments CodeEnv/BindingEnv, and compiles cleanly
    const rawAll = await runTestCli(["code", "types", "--raw", "--db", "db_1"], {
      backend: { codeDescribe },
    });
    expect(rawAll.code, rawAll.stderr).toBe(0);
    expect(rawAll.stdout).toContain("interface CodeEnv");
    expect(rawAll.stdout).toContain("interface BindingEnv");
    expect(rawAll.stdout).toContain("// Binding: TRACKER — Issue tracker");
    expect(rawAll.stdout).toContain('declare module "flamingo:bindings/TRACKER" {');
    expect(rawAll.stdout).toContain('declare module "flamingo:bindings/BILLING" {');
    expect(rawAll.stdout).toContain('declare module "flamingo:bindings/LEGACY" {');
    // M2: control characters and newlines collapsed onto a single // comment line
    expect(rawAll.stdout).toContain("// Binding: BILLING — Billing */ declare const evil: any; ok");
    expect(rawAll.stdout).not.toContain("Billing\n*/");
    // Redundant `declare` stripped inside ambient module blocks
    expect(rawAll.stdout).not.toContain("  declare private env: BindingEnv;");
    expect(rawAll.stdout).toContain("  private env: BindingEnv;");
    // No top-level export default outside `declare module`
    expect(rawAll.stdout).not.toMatch(/^export\s+/m);
    // CodeEnv & BindingEnv augmentations include default-exported bindings only
    expect(rawAll.stdout).toContain(
      'interface CodeEnv {\n  TRACKER: InstanceType<typeof import("flamingo:bindings/TRACKER").default>;\n  BILLING: InstanceType<typeof import("flamingo:bindings/BILLING").default>;\n}',
    );
    expect(rawAll.stdout).toContain(
      'interface BindingEnv {\n  TRACKER: InstanceType<typeof import("flamingo:bindings/TRACKER").default>;\n  BILLING: InstanceType<typeof import("flamingo:bindings/BILLING").default>;\n}',
    );
    expect(rawAll.stdout).not.toContain('LEGACY: InstanceType<typeof import("flamingo:bindings/LEGACY")');
    expect(() => JSON.parse(rawAll.stdout)).toThrow();

    // Verify generated .d.ts compiles cleanly under strict TypeScript with typed env access
    const envDtsPath = join(workDir, "flamingo-env.d.ts");
    const useTsPath = join(workDir, "use-env.ts");
    await writeFile(envDtsPath, rawAll.stdout, "utf8");
    await writeFile(
      useTsPath,
      [
        "export default async function (env: CodeEnv) {",
        "  const tracker: { ok: boolean } = await env.TRACKER.ping();",
        "  const billing: { cents: number } = await env.BILLING.charge();",
        "  return { tracker, billing };",
        "}",
        "export async function fromBinding(env: BindingEnv) {",
        "  const tracker: { ok: boolean } = await env.TRACKER.ping();",
        "  const billing: { cents: number } = await env.BILLING.charge();",
        "  return { tracker, billing };",
        "}",
      ].join("\n"),
      "utf8",
    );
    const tscPath = fileURLToPath(new URL("../../../node_modules/.bin/tsc", import.meta.url));
    try {
      execFileSync(
        tscPath,
        ["--noEmit", "--strict", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", envDtsPath, useTsPath],
        { cwd: workDir, encoding: "utf8", stdio: "pipe" },
      );
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(`tsc failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
    }
  });

  it("rejects invalid binding names, missing/invalid files, and empty or oversized code with INVALID_QUERY offline", async () => {
    await writeFile(join(workDir, "valid.ts"), "export default class Ok {}", "utf8");
    await writeFile(join(workDir, "empty.ts"), "   \n\t  ", "utf8");
    await writeFile(join(workDir, "binary.ts"), Buffer.from([0xff, 0xfe, 0xfd]));
    await writeFile(join(workDir, "huge.ts"), "a".repeat(MAX_CODE_SOURCE_BYTES + 1), "utf8");

    const cases: string[][] = [
      // Reserved and malformed binding names
      ["bindings", "push", "DB", "valid.ts", "--json-errors"],
      ["bindings", "push", "CALLER", "valid.ts", "--json-errors"],
      ["bindings", "push", "lowercase", "valid.ts", "--json-errors"],
      ["bindings", "push", "123_BAD", "valid.ts", "--json-errors"],
      ["bindings", "delete", "DB", "--json-errors"],
      ["bindings", "delete", "CALLER", "--json-errors"],
      ["bindings", "delete", "lowercase", "--json-errors"],
      // Missing, directory, non-UTF-8, empty, or oversized binding files & bad --description
      ["bindings", "push", "TRACKER", "does-not-exist.ts", "--json-errors"],
      ["bindings", "push", "TRACKER", ".", "--json-errors"],
      ["bindings", "push", "TRACKER", "binary.ts", "--json-errors"],
      ["bindings", "push", "TRACKER", "empty.ts", "--json-errors"],
      ["bindings", "push", "TRACKER", "huge.ts", "--json-errors"],
      ["bindings", "push", "TRACKER", "valid.ts", "--description", "   ", "--json-errors"],
      // Invalid code run inputs
      ["code", "run", "   ", "--json-errors"],
      ["code", "run", "@", "--json-errors"],
      ["code", "run", "@does-not-exist.ts", "--json-errors"],
      ["code", "run", "@empty.ts", "--json-errors"],
      ["code", "run", "@binary.ts", "--json-errors"],
      ["code", "run", "@huge.ts", "--json-errors"],
      // Invalid code types name
      ["code", "types", "   ", "--json-errors"],
    ];

    for (const argv of cases) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected failure for ${argv.join(" ")}`).toBe(1);
      expect(res.transport).not.toHaveBeenCalled();
      expect(JSON.parse(res.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
    }
  });

  it("reads UTF-8 source from stdin ('-') in `bindings push` and `code run`", async () => {
    const withStdin = async <T>(content: string | Buffer, fn: () => Promise<T>): Promise<T> => {
      const orig = Object.getOwnPropertyDescriptor(process, "stdin");
      Object.defineProperty(process, "stdin", {
        value: Readable.from([typeof content === "string" ? Buffer.from(content, "utf8") : content]),
        configurable: true,
      });
      try {
        return await fn();
      } finally {
        if (orig) Object.defineProperty(process, "stdin", orig);
      }
    };

    const bindingSource = "export default class StdinBinding { ok(): boolean { return true; } }";
    const pushDry = await withStdin(bindingSource, () =>
      runTestCli(["bindings", "push", "STDIN_BINDING", "-", "--description", "From stdin", "--dry-run"], {
        failOnConnect: true,
      }),
    );
    expect(pushDry.code, pushDry.stderr).toBe(0);
    expect(JSON.parse(pushDry.stdout)).toEqual({
      command: "bindings push",
      toolName: "bindings_manage",
      dryRun: true,
      validated: true,
      input: {
        action: "install",
        name: "STDIN_BINDING",
        binding: {
          description: "From stdin",
          source: bindingSource,
        },
      },
    });

    const runSource = "export default async () => 'from-stdin';";
    const runDry = await withStdin(runSource, () =>
      runTestCli(["code", "run", "-", "--db", "db_1", "--dry-run"], { failOnConnect: true }),
    );
    expect(runDry.code, runDry.stderr).toBe(0);
    expect(JSON.parse(runDry.stdout)).toEqual({
      command: "code run",
      toolName: "code_execute",
      dryRun: true,
      validated: true,
      input: {
        databaseId: "db_1",
        code: runSource,
      },
    });

    const badStdin = await withStdin(Buffer.from([0xff, 0xfe]), () =>
      runTestCli(["bindings", "push", "STDIN_BINDING", "-", "--json-errors"], { failOnConnect: true }),
    );
    expect(badStdin.code).toBe(1);
    expect(JSON.parse(badStdin.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
  });

  it("preserves flattened server commands (`bindings get`, `bindings install`, `code execute`, `code describe`) without collision", async () => {
    for (const argv of [
      ["schema", "bindings_manage"],
      ["schema", "bindings", "get"],
      ["schema", "bindings", "install"],
      ["schema", "code", "execute"],
      ["schema", "code", "describe"],
      ["schema", "bindings", "list"],
      ["schema", "bindings", "push"],
      ["schema", "bindings", "delete"],
      ["schema", "code", "run"],
      ["schema", "code", "types"],
    ]) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected schema success for ${argv.join(" ")}: ${res.stderr}`).toBe(0);
    }
  });
});
