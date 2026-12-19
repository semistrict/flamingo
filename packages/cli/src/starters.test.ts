import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend, testAuth } from "@flamingo/commands/testing";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import {
  DatabaseProjectManifestSchema,
  parseJsonc,
  type DatabaseMeta,
  type DatabaseTemplateInfo,
} from "@flamingo/protocol";
import { runCli } from "./cli.ts";
import { BUILTIN_STARTER_CATALOG, type BuiltinStarterCatalogEntry } from "./commands/workflows/starters.ts";

let configDir: string;
let workDir: string;

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), "flamingo-starters-cfg-"));
  workDir = await mkdtemp(join(tmpdir(), "flamingo-starters-work-"));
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
    failOnConnect?: boolean;
  } = {},
) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const fetchCatalog = vi.fn(async () => {
    throw new Error("Catalog discovery should not run for local starters/meta workflows");
  });
  const transport = vi.fn(async () => {
    if (opts.failOnConnect) {
      throw new Error("Transport should not have been called for offline command");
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
    },
    transport,
    fetchCatalog,
  });

  return {
    code,
    stdout: stdout.join("\n"),
    stderr: stderr.join("\n"),
    transport,
    fetchCatalog,
  };
}

function loadRepoExampleStarters(): BuiltinStarterCatalogEntry[] {
  const examplesDir = new URL("../../../examples/", import.meta.url).pathname;
  const entries: BuiltinStarterCatalogEntry[] = [];

  for (const dirName of readdirSync(examplesDir).sort()) {
    const manifestPath = join(examplesDir, dirName, "flamingo.jsonc");
    if (!existsSync(manifestPath)) continue;
    const raw = parseJsonc(readFileSync(manifestPath, "utf8"), manifestPath);
    const manifest = DatabaseProjectManifestSchema.parse(raw);
    if (!manifest.starter) continue;

    const hasBindings = Boolean(manifest.bindings && Object.keys(manifest.bindings).length > 0);
    const hasSite = manifest.pages !== undefined;
    entries.push({
      slug: manifest.starter.slug,
      title: manifest.starter.title,
      summary: manifest.starter.summary,
      category: manifest.starter.category,
      order: manifest.starter.order ?? 100,
      highlights: manifest.starter.highlights ?? [],
      requiresConnections: manifest.starter.requiresConnections ?? [],
      hasBindings,
      hasSite,
    });
  }

  entries.sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
  return entries;
}

describe("flamingo starters CLI workflow", () => {
  it("stays in 100% parity with every examples/*/flamingo.jsonc starter manifest", () => {
    const fromRepo = loadRepoExampleStarters();
    expect(fromRepo).toHaveLength(9);
    expect(BUILTIN_STARTER_CATALOG).toEqual(fromRepo);
  });

  it("lists all 9 built-in starters offline with zero credentials or network", async () => {
    const jsonRes = await runTestCli(["starters", "list", "--json"], { failOnConnect: true });
    expect(jsonRes.code, jsonRes.stderr).toBe(0);
    expect(jsonRes.transport).not.toHaveBeenCalled();
    expect(jsonRes.fetchCatalog).not.toHaveBeenCalled();

    const parsed = JSON.parse(jsonRes.stdout) as { starters: BuiltinStarterCatalogEntry[] };
    expect(parsed.starters).toHaveLength(9);
    expect(parsed.starters).toEqual(loadRepoExampleStarters());

    const textRes = await runTestCli(["starters", "list"], { failOnConnect: true });
    expect(textRes.code, textRes.stderr).toBe(0);
    expect(textRes.transport).not.toHaveBeenCalled();
    expect(textRes.stdout).toContain("Flamingo Built-in Starters (9 available offline)");
    for (const starter of BUILTIN_STARTER_CATALOG) {
      expect(textRes.stdout).toContain(starter.slug);
      expect(textRes.stdout).toContain(starter.title);
    }
  });

  it("filters starters cleanly with --category ops and rejects invalid categories", async () => {
    const res = await runTestCli(["starters", "list", "--category", "ops", "--json"], { failOnConnect: true });
    expect(res.code, res.stderr).toBe(0);
    expect(res.transport).not.toHaveBeenCalled();

    const parsed = JSON.parse(res.stdout) as { starters: BuiltinStarterCatalogEntry[] };
    expect(parsed.starters.map((s) => s.slug)).toEqual([
      "github-repo-pulse",
      "aws-ops",
      "cloudflare-ops",
    ]);
    expect(parsed.starters.every((s) => s.category === "ops")).toBe(true);

    const invalid = await runTestCli(["starters", "list", "--category", "unknown", "--json-errors"], {
      failOnConnect: true,
    });
    expect(invalid.code).toBe(1);
    expect(JSON.parse(invalid.stderr)).toMatchObject({
      error: {
        code: "INVALID_QUERY",
        details: { category: "unknown", validCategories: ["team", "ops", "data", "agents"] },
      },
    });
  });

  it("merges live org templates with --live while deduplicating built-in starters", async () => {
    const templatesList = vi.fn<FlamingoBackend["templatesList"]>(async (): Promise<DatabaseTemplateInfo[]> => [
      {
        orgId: "org_acme",
        databaseId: "db_custom_tpl",
        title: "Acme Runbook",
        description: "Org-internal incident runbook template.",
        visibility: "org",
        updatedAt: "2026-06-01T00:00:00.000Z",
      },
      {
        orgId: "flamingo",
        databaseId: "issue-tracker",
        title: "Issue Tracker",
        description: "Built-in starter duplicate.",
        visibility: "public",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    const res = await runTestCli(["starters", "list", "--live", "--json"], {
      backend: { templatesList },
    });
    expect(res.code, res.stderr).toBe(0);
    expect(templatesList).toHaveBeenCalledTimes(1);

    const parsed = JSON.parse(res.stdout) as {
      starters: BuiltinStarterCatalogEntry[];
      orgTemplates: DatabaseTemplateInfo[];
    };
    expect(parsed.starters).toHaveLength(9);
    expect(parsed.orgTemplates).toHaveLength(1);
    expect(parsed.orgTemplates[0]?.databaseId).toBe("db_custom_tpl");

    // --offline overrides --live and never connects.
    const offlineOverride = await runTestCli(["starters", "list", "--live", "--offline", "--json"], {
      failOnConnect: true,
    });
    expect(offlineOverride.code, offlineOverride.stderr).toBe(0);
    expect(offlineOverride.transport).not.toHaveBeenCalled();
  });

  it("previews the exact database_manage create payload with --dry-run offline", async () => {
    const res = await runTestCli(["starters", "launch", "aws-ops", "--dry-run"], {
      failOnConnect: true,
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.transport).not.toHaveBeenCalled();
    expect(res.fetchCatalog).not.toHaveBeenCalled();

    const parsed = JSON.parse(res.stdout) as {
      command: string;
      toolName: string;
      dryRun: boolean;
      validated: boolean;
      starter: BuiltinStarterCatalogEntry;
      input: Record<string, unknown>;
    };
    expect(parsed).toMatchObject({
      command: "starters launch",
      toolName: "database_manage",
      dryRun: true,
      validated: true,
      starter: {
        slug: "aws-ops",
        title: "Keyless AWS Ops Dashboard",
        category: "ops",
      },
      input: {
        action: "create",
        name: "Keyless AWS Ops Dashboard",
        template: "flamingo/aws-ops",
      },
    });

    // Supports custom --name, --folder, --id, and qualified flamingo/<slug> refs.
    const custom = await runTestCli(
      [
        "starters",
        "launch",
        "flamingo/aws-ops",
        "--name",
        "Prod AWS Ops",
        "--folder",
        "fld_ops",
        "--id",
        "db_aws_prod",
        "--dry-run",
      ],
      { failOnConnect: true },
    );
    expect(custom.code, custom.stderr).toBe(0);
    expect(JSON.parse(custom.stdout).input).toEqual({
      action: "create",
      name: "Prod AWS Ops",
      template: "flamingo/aws-ops",
      folderId: "fld_ops",
      id: "db_aws_prod",
    });
  });

  it("returns a canonical NOT_FOUND error with valid starter slug hints for an unknown slug", async () => {
    const res = await runTestCli(["starters", "launch", "unknown-slug", "--json-errors"], {
      failOnConnect: true,
    });
    expect(res.code).toBe(1);
    expect(res.transport).not.toHaveBeenCalled();

    const envelope = JSON.parse(res.stderr) as {
      error: { code: string; message: string; details: { slug: string; availableStarters: string[] }; hint: string };
    };
    expect(envelope.error.code).toBe("NOT_FOUND");
    expect(envelope.error.message).toContain("unknown-slug");
    expect(envelope.error.details.availableStarters).toEqual(BUILTIN_STARTER_CATALOG.map((s) => s.slug));
    expect(envelope.error.hint).toContain("issue-tracker");
    expect(envelope.error.hint).toContain("aws-ops");
  });

  it("launches a starter through database_manage and prints { id, name, slug, siteUrl, starter, next }", async () => {
    const databaseCreate = vi.fn<FlamingoBackend["databaseCreate"]>(
      async (_auth, input): Promise<DatabaseMeta> => ({
        id: "db_launched_1",
        orgId: "org_acme",
        name: input.name ?? "Keyless AWS Ops Dashboard",
        slug: "prod-aws-ops",
        ownerId: "usr_1",
        folderId: input.folderId ?? null,
        createdAt: "2026-06-01T00:00:00.000Z",
        hasSite: true,
        siteRoute: "/",
        siteUrl: "https://acme.flamingo.semistrict.com/prod-aws-ops/",
      }),
    );

    const res = await runTestCli(
      ["starters", "launch", "aws-ops", "--name", "Prod AWS Ops", "--folder", "fld_ops"],
      { backend: { databaseCreate } },
    );
    expect(res.code, res.stderr).toBe(0);
    expect(databaseCreate).toHaveBeenCalledTimes(1);
    expect(databaseCreate.mock.calls[0]![1]).toEqual({
      name: "Prod AWS Ops",
      template: "flamingo/aws-ops",
      folderId: "fld_ops",
    });

    const out = JSON.parse(res.stdout) as {
      id: string;
      name: string;
      slug: string | null;
      siteUrl: string | null;
      starter: { slug: string; title: string; category: string; requiresConnections: string[] };
      next: string;
    };
    expect(out).toMatchObject({
      id: "db_launched_1",
      name: "Prod AWS Ops",
      slug: "prod-aws-ops",
      siteUrl: "https://acme.flamingo.semistrict.com/prod-aws-ops/",
      starter: {
        slug: "aws-ops",
        title: "Keyless AWS Ops Dashboard",
        category: "ops",
        requiresConnections: ["aws"],
      },
    });
    expect(out.next).toContain("https://acme.flamingo.semistrict.com/prod-aws-ops/");
    expect(out.next).toContain("--db db_launched_1");
    expect(out.next).toContain("aws");
  });

  it("ranks starters commands at the top of `flamingo search` and exposes valid offline `flamingo schema`", async () => {
    const searchStarter = await runTestCli(["search", "starter"], { failOnConnect: true });
    expect(searchStarter.code, searchStarter.stderr).toBe(0);
    const starterHits = JSON.parse(searchStarter.stdout) as Array<{ command: string }>;
    expect(starterHits.slice(0, 2).map((h) => h.command).sort()).toEqual(["starters launch", "starters list"]);

    const searchLaunch = await runTestCli(["search", "launch starter"], { failOnConnect: true });
    expect(searchLaunch.code, searchLaunch.stderr).toBe(0);
    const launchHits = JSON.parse(searchLaunch.stdout) as Array<{ command: string }>;
    expect(launchHits[0]?.command).toBe("starters launch");

    for (const synonym of ["gallery", "examples", "quickstart", "demo"]) {
      const hitRes = await runTestCli(["search", synonym], { failOnConnect: true });
      expect(hitRes.code, hitRes.stderr).toBe(0);
      const hits = JSON.parse(hitRes.stdout) as Array<{ command: string }>;
      expect(
        hits.some((h) => h.command === "starters list" || h.command === "starters launch"),
        `synonym '${synonym}' should match starters commands; got ${JSON.stringify(hits.map((h) => h.command))}`,
      ).toBe(true);
    }

    const schemaRes = await runTestCli(["schema", "starters", "launch"], { failOnConnect: true });
    expect(schemaRes.code, schemaRes.stderr).toBe(0);
    const schema = JSON.parse(schemaRes.stdout) as {
      command: string;
      kind: string;
      summary: string;
      positionals: Array<{ name: string }>;
      options: Array<{ name: string; type: string }>;
    };
    expect(schema).toMatchObject({
      command: "starters launch",
      kind: "workflow",
      positionals: [{ name: "slug" }],
    });
    expect(schema.options.map((o) => o.name)).toEqual(expect.arrayContaining(["name", "folder", "id"]));
  });
});
