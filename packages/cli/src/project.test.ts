import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FlamingoError, parseJsonc, type RecordEnvelope } from "@flamingo/protocol";
import { runCli, type TransportFactory } from "./cli.ts";
import { deriveProjectSiteName } from "./project/site-name.ts";
import { validateProjectOffline } from "./project.ts";
import { createFlamingoMcpServer } from "@flamingo/mcp";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import type { FlamingoBackend } from "@flamingo/commands";
import { stubBackend } from "@flamingo/commands/testing";

const AUTH = {
  orgId: "org_proj",
  principalType: "user" as const,
  uid: "usr_owner",
  issuer: null,
  member: { id: "mem_1", roles: ["admin"], siteGrants: ["*"] },
  siteRoles: ["owner"],
  agent: null,
  session: null,
  claims: {},
  scopes: ["*"],
};

function makeMockBackend() {
  const records = new Map<string, RecordEnvelope>();

  const backend: Partial<FlamingoBackend> = {
    recordsQuery: async (_auth, input) => {
      const col = input.query.collection;
      const matches = [...records.values()].filter((r) => r.collection === col);
      return {
        records: matches,
        nextCursor: null,
        ops: { read: matches.length, write: 0, delete: 0, quotaRemaining: 1000 },
      };
    },
    recordsMutate: async (_auth, input) => {
      const results: unknown[] = [];
      for (const op of input.operations) {
        if (op.op === "create") {
          const id = op.id ?? `rec_${records.size + 1}`;
          const path = `${op.collection}/${id}`;
          const rec: RecordEnvelope = {
            id,
            path,
            collection: op.collection,
            version: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            ownerId: "usr_owner",
            sessionId: null,
            createdBy: null,
            updatedBy: null,
            data: { ...op.data },
          };
          records.set(path, rec);
          results.push(rec);
        } else if (op.op === "delete") {
          records.delete(op.path);
          results.push({ deleted: true, path: op.path });
        }
      }
      return { results };
    },
  };

  const transport: TransportFactory = async () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = createFlamingoMcpServer({ backend: stubBackend(backend), auth: AUTH });
    await mcp.connect(server);
    return client;
  };

  return { records, transport };
}

describe("flamingo project format (flamingo.jsonc): init, validate, seed", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "flamingo-proj-test-"));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function run(
    argv: string[],
    opts: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      transport?: TransportFactory;
    } = {},
  ) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      io: {
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
        env: { FLAMINGO_CONFIG_DIR: join(tmpDir, ".cfg"), FLAMINGO_URL: "http://127.0.0.1:8787", ...opts.env },
        cwd: opts.cwd ?? tmpDir,
      },
      transport: opts.transport,
    });
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  }

  it("scaffolds a Git-initialized JSONC project with `flamingo init` and validates offline", async () => {
    const projectDir = join(tmpDir, "my-board");

    const initRes = await run(["init", projectDir]);
    expect(initRes.code, initRes.stderr).toBe(0);
    const initJson = JSON.parse(initRes.stdout) as { files: string[]; gitInitialized: boolean; next: string[] };
    expect(initJson.files).toContain("flamingo.jsonc");
    expect(initJson.files).toContain("flamingo.rules");
    expect(initJson.files).toContain("pages/index.tsx");
    expect(initJson.gitInitialized).toBe(true);
    expect(await readFile(join(projectDir, ".git/hooks/pre-push"), "utf8")).toContain("@semistrict/flamingo git pre-push");
    const next = initJson.next.join("\n");
    expect(next.indexOf("flamingo dev")).toBeGreaterThan(-1);
    expect(next.indexOf("flamingo dev")).toBeLessThan(next.indexOf("flamingo deploy --create"));
    await expect(access(join(projectDir, ".git"))).resolves.toBeUndefined();

    const rawManifest = await readFile(join(projectDir, "flamingo.jsonc"), "utf8");
    expect(rawManifest).toContain("// Run locally: npx @semistrict/flamingo dev");
    // The rest is where Flamingo looks for it.
    expect(parseJsonc(rawManifest)).toEqual({ name: "my-board" });

    const validation = await validateProjectOffline(projectDir);
    expect(validation.rules).toMatchObject({ valid: true });
    expect(validation.site).toMatchObject({ app: "index.tsx" });
  });

  it("supports `flamingo seed` with idempotency and offline --dry-run", async () => {
    const mock = makeMockBackend();
    const projectDir = join(tmpDir, "seeded-app");
    await mkdir(join(projectDir, "site"), { recursive: true });
    await writeFile(
      join(projectDir, "flamingo.jsonc"),
      `{
  "schemaVersion": 1,
  "name": "seeded-app",
  "site": { "dir": "site", "spa": true },
  "seed": "seed.jsonc",
}
`,
    );
    await writeFile(join(projectDir, "site", "index.html"), "<!doctype html><h1>Seeded</h1>\n");
    await writeFile(
      join(projectDir, "seed.jsonc"),
      `// Initial seed data
{
  "channels": {
    "general": { "title": "General" },
  },
}
`,
    );

    const dry = await run(["seed", projectDir, "--site", "site_live", "--dry-run"]);
    expect(dry.code, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({
      dryRun: true,
      siteId: "site_live",
      seed: { documentCount: 1 },
    });

    const first = await run(["seed", projectDir, "--site", "site_live"], { transport: mock.transport });
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout).seed).toEqual({ created: 1, skipped: 0, total: 1 });
    expect(mock.records.has("channels/general")).toBe(true);

    const second = await run(["seed", projectDir, "--site", "site_live"], { transport: mock.transport });
    expect(second.code, second.stderr).toBe(0);
    expect(JSON.parse(second.stdout).seed).toEqual({ created: 0, skipped: 1, total: 1 });
  });

  it("rejects invalid rules and missing binding source files during offline validation", async () => {
    const invalidRulesDir = join(tmpDir, "invalid-rules-app");
    await mkdir(invalidRulesDir, { recursive: true });
    await writeFile(
      join(invalidRulesDir, "flamingo.jsonc"),
      `{ "schemaVersion": 1, "name": "invalid-rules-app", "rules": "flamingo.rules" }\n`,
    );
    await writeFile(join(invalidRulesDir, "flamingo.rules"), "match /notes/{noteId} {\n  allow read: if @@@;\n}\n");
    await expect(validateProjectOffline(invalidRulesDir)).rejects.toMatchObject({ code: "INVALID_RULES" });

    const missingBindingDir = join(tmpDir, "missing-binding-app");
    await mkdir(missingBindingDir, { recursive: true });
    await writeFile(
      join(missingBindingDir, "flamingo.jsonc"),
      JSON.stringify({
        schemaVersion: 1,
        name: "missing-binding-app",
        bindings: { GONE: { description: "Missing.", source: "bindings/gone.ts" } },
      }),
    );
    await expect(validateProjectOffline(missingBindingDir)).rejects.toThrow(
      "Binding 'GONE' source file 'bindings/gone.ts' not found",
    );
  });

  it("finds a binding in bindings/ that flamingo.jsonc does not name", async () => {
    const dir = join(tmpDir, "conventional-app");
    await mkdir(join(dir, "bindings"), { recursive: true });
    await writeFile(join(dir, "flamingo.jsonc"), "{}");
    await writeFile(join(dir, "bindings/team-tasks.ts"), "/** The team's tasks. */\nexport default class TeamTasks {\n  list() { return []; }\n}\n");
    expect((await validateProjectOffline(dir)).bindings).toEqual({ count: 1, names: ["TEAM_TASKS"] });
  });

  it("derives project database names from both POSIX and Windows paths (L4)", () => {
    expect(deriveProjectSiteName("C:\\Users\\alice\\my-app")).toBe("my-app");
    expect(deriveProjectSiteName("C:\\Users\\alice\\my-app\\")).toBe("my-app");
    expect(deriveProjectSiteName("C:/Users/alice/my-app/")).toBe("my-app");
    expect(deriveProjectSiteName("/Users/alice/my-app")).toBe("my-app");
    expect(deriveProjectSiteName("/Users/alice/my-app/")).toBe("my-app");
    expect(deriveProjectSiteName("my-app")).toBe("my-app");
    expect(deriveProjectSiteName("C:\\")).toBe("flamingo-app");
    expect(deriveProjectSiteName("/")).toBe("flamingo-app");
    expect(deriveProjectSiteName("")).toBe("flamingo-app");
  });
});
