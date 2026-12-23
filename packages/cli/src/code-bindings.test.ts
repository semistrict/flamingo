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

    const res = await runTestCli(["bindings", "list", "--site", "site_1"], {
      backend: { bindingsList },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(bindingsList).toHaveBeenCalledTimes(1);
    expect(bindingsList.mock.calls[0]![1]).toEqual({ siteId: "site_1" });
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

  it("executes inline code and @file via `code run` and validates --dry-run offline", async () => {
    const fileCode = "export default async function (env) {\n  return await env.DB.query({ collection: 'tasks' });\n}\n";
    await writeFile(join(workDir, "script.ts"), fileCode, "utf8");

    const codeExecute = vi.fn<FlamingoBackend["codeExecute"]>(async (_auth, input) => ({
      result: { ranLength: input.code.length },
      logs: [{ level: "info", message: "done" }],
    }));

    // Offline --dry-run with inline code and no --site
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

    // Offline --dry-run with @file and --site
    const dryFile = await runTestCli(["code", "run", "@script.ts", "--site", "site_1", "--dry-run"], {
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
        siteId: "site_1",
        code: fileCode,
      },
    });

    // Execute inline code
    const ranInline = await runTestCli(["code", "run", "export default async () => 42", "--site", "site_1"], {
      backend: { codeExecute },
    });
    expect(ranInline.code, ranInline.stderr).toBe(0);
    expect(codeExecute).toHaveBeenCalledTimes(1);
    expect(codeExecute.mock.calls[0]![1]).toEqual({
      siteId: "site_1",
      code: "export default async () => 42",
    });
    expect(JSON.parse(ranInline.stdout)).toEqual({
      result: { ranLength: "export default async () => 42".length },
      logs: [{ level: "info", message: "done" }],
    });

    // Execute @file
    const ranFile = await runTestCli(["code", "run", "@script.ts", "--site", "site_1"], {
      backend: { codeExecute },
    });
    expect(ranFile.code, ranFile.stderr).toBe(0);
    expect(codeExecute).toHaveBeenCalledTimes(2);
    expect(codeExecute.mock.calls[1]![1]).toEqual({
      siteId: "site_1",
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

    const ranEscaped = await runTestCli(["code", "run", escapedInline, "--site", "site_1"], {
      backend: { codeExecute },
    });
    expect(ranEscaped.code, ranEscaped.stderr).toBe(0);
    expect(codeExecute).toHaveBeenCalledTimes(3);
    expect(codeExecute.mock.calls[2]![1]).toEqual({
      siteId: "site_1",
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
    const jsonOverview = await runTestCli(["code", "types", "--site", "site_1"], {
      backend: { codeDescribe },
    });
    expect(jsonOverview.code, jsonOverview.stderr).toBe(0);
    expect(codeDescribe).toHaveBeenCalledTimes(1);
    expect(codeDescribe.mock.calls[0]![1]).toEqual({ siteId: "site_1" });
    expect(JSON.parse(jsonOverview.stdout)).toEqual(overviewEntries);

    // Default JSON for a single entry
    const jsonOne = await runTestCli(["code", "types", "TRACKER", "--site", "site_1"], {
      backend: { codeDescribe },
    });
    expect(jsonOne.code, jsonOne.stderr).toBe(0);
    expect(JSON.parse(jsonOne.stdout)).toMatchObject({ name: "TRACKER", types: trackerTypes });

    // --raw for a single entry prints raw .d.ts directly to stdout
    const rawOne = await runTestCli(["code", "types", "TRACKER", "--raw", "--site", "site_1"], {
      backend: { codeDescribe },
    });
    expect(rawOne.code, rawOne.stderr).toBe(0);
    expect(rawOne.stdout).toBe(trackerTypes);

    // --raw without name wraps bindings in ambient modules, sanitizes comments, augments CodeEnv/BindingEnv, and compiles cleanly
    const rawAll = await runTestCli(["code", "types", "--raw", "--site", "site_1"], {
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

  it("rejects missing/invalid files and empty or oversized code with INVALID_QUERY offline", async () => {
    await writeFile(join(workDir, "empty.ts"), "   \n\t  ", "utf8");
    await writeFile(join(workDir, "binary.ts"), Buffer.from([0xff, 0xfe, 0xfd]));
    await writeFile(join(workDir, "huge.ts"), "a".repeat(MAX_CODE_SOURCE_BYTES + 1), "utf8");

    const cases: string[][] = [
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

  it("reads UTF-8 source from stdin ('-') in `code run`", async () => {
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

    const runSource = "export default async () => 'from-stdin';";
    const runDry = await withStdin(runSource, () =>
      runTestCli(["code", "run", "-", "--site", "site_1", "--dry-run"], { failOnConnect: true }),
    );
    expect(runDry.code, runDry.stderr).toBe(0);
    expect(JSON.parse(runDry.stdout)).toEqual({
      command: "code run",
      toolName: "code_execute",
      dryRun: true,
      validated: true,
      input: {
        siteId: "site_1",
        code: runSource,
      },
    });

    const badStdin = await withStdin(Buffer.from([0xff, 0xfe]), () =>
      runTestCli(["code", "run", "-", "--json-errors"], { failOnConnect: true }),
    );
    expect(badStdin.code).toBe(1);
    expect(JSON.parse(badStdin.stderr)).toMatchObject({ error: { code: "INVALID_QUERY" } });
  });

  it("preserves flattened server commands (`bindings get`, `code execute`, `code describe`) without collision", async () => {
    for (const argv of [
      ["schema", "bindings_manage"],
      ["schema", "bindings", "get"],
      ["schema", "code", "execute"],
      ["schema", "code", "describe"],
      ["schema", "bindings", "list"],
      ["schema", "code", "run"],
      ["schema", "code", "types"],
    ]) {
      const res = await runTestCli(argv, { failOnConnect: true });
      expect(res.code, `expected schema success for ${argv.join(" ")}: ${res.stderr}`).toBe(0);
    }
  });
});
