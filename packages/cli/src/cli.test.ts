import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { FlamingoClient } from "@flamingo/client";
import { collectSiteFiles, pushPagesDirectory, runCli } from "./index.ts";

describe("@flamingo/cli", () => {
  it("collects static site files recursively and pushes inline + binary assets with --spa and --prune", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flamingo-pages-"));
    try {
      await writeFile(join(dir, "index.html"), "<h1>Home</h1>");
      await mkdir(join(dir, "assets"));
      await writeFile(join(dir, "assets", "logo.png"), new Uint8Array([137, 80, 78, 71]));
      await writeFile(join(dir, ".hidden"), "skip-me");

      const files = await collectSiteFiles(dir);
      expect(files.map((f) => f.route)).toEqual(["/assets/logo.png", "/index.html"]);
      expect(files[0]!.isText).toBe(false);
      expect(files[1]!.isText).toBe(true);

      const created: Array<{ id?: string; data: Record<string, unknown> }> = [];
      const deleted: string[] = [];

      const fakeClient = {
        collection: () => ({
          query: vi.fn(async () => ({
            records: [{ id: "pg_stale" }],
            nextCursor: null,
          })),
          get: vi.fn(async () => null),
          create: vi.fn(async (data: Record<string, unknown>, opts?: { id?: string }) => {
            created.push({ id: opts?.id, data });
            return { id: opts?.id };
          }),
          update: vi.fn(),
          delete: vi.fn(async (id: string) => {
            deleted.push(id);
            return { deleted: true, path: `flamingo:pages/${id}` };
          }),
        }),
      } as unknown as FlamingoClient;

      const res = await pushPagesDirectory(fakeClient, dir, { spa: true, prune: true });
      expect(res.uploaded).toBe(2);
      expect(res.pruned).toBe(1);
      expect(deleted).toEqual(["pg_stale"]);

      const htmlCreate = created.find((c) => c.data.route === "/index.html");
      expect(htmlCreate?.data.body).toBe("<h1>Home</h1>");
      expect(htmlCreate?.data.spaFallback).toBe(true);

      const pngCreate = created.find((c) => c.data.route === "/assets/logo.png");
      expect((pngCreate?.data.asset as { kind?: string })?.kind).toBe("flamingo_asset_upload");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns non-zero exit code when security audit fails", async () => {
    const out: string[] = [];
    const fakeClient = {
      admin: {
        securityAudit: vi.fn(async () => ({
          version: "1.0.0",
          state: "fail",
          checks: [{ id: "open", title: "Open write", state: "fail" }],
        })),
      },
    } as unknown as FlamingoClient;

    const code = await runCli(
      ["audit", "--tenant", "tnt_1", "--db", "db_1", "--token", "tok"],
      { stdout: (m) => out.push(m), stderr: () => {}, env: {} },
      () => fakeClient,
    );
    expect(code).toBe(1);
    expect(out.join("\n")).toContain("Open write");
  });

  it("converts rules between source text and JSON AST offline, and pushes either form", async () => {
    const dir = await mkdtemp(join(tmpdir(), "flamingo-rules-"));
    try {
      const source = `// comments are not part of the AST
match /tasks/{taskId} { allow read: if request.auth != null; }`;
      await writeFile(join(dir, "flamingo.rules"), source);
      const io = (out: string[]) => ({ stdout: (m: string) => out.push(m), stderr: (m: string) => out.push(m), env: {} });

      const astOut: string[] = [];
      expect(await runCli(["rules", "ast", join(dir, "flamingo.rules")], io(astOut))).toBe(0);
      const ast = JSON.parse(astOut.join("\n")) as { matches: Array<{ allows: unknown[] }> };
      expect(ast.matches[0]!.allows).toHaveLength(1);

      await writeFile(join(dir, "rules.json"), astOut.join("\n"));
      const fmtOut: string[] = [];
      expect(await runCli(["rules", "fmt", join(dir, "rules.json")], io(fmtOut))).toBe(0);
      expect(fmtOut.join("\n")).toBe(`match /tasks/{taskId} {
  allow read: if request.auth != null;
}`);

      const applied: unknown[] = [];
      const fakeClient = {
        admin: {
          rulesGet: vi.fn(async () => ({
            version: 3,
            rules: "",
            indexes: [],
            unindexedFields: [{ match: "flamingo:pages/{pageId}", fields: ["body"] }],
            fullTextFields: [],
            vectorFields: [],
          })),
          rulesPlan: vi.fn(async () => ({ valid: true, diagnostics: [], indexCount: 0, unindexedFieldCount: 1 })),
          rulesApply: vi.fn(async (bundle: unknown) => {
            applied.push(bundle);
            return { version: 4 };
          }),
        },
      } as unknown as FlamingoClient;
      const flags = ["--tenant", "org_1", "--db", "db_1", "--token", "tok"];
      expect(await runCli(["rules", "push", join(dir, "rules.json"), ...flags], io([]), () => fakeClient)).toBe(0);
      expect(await runCli(["rules", "push", join(dir, "flamingo.rules"), ...flags], io([]), () => fakeClient)).toBe(0);
      expect(applied).toEqual([
        {
          rules: ast,
          indexes: [],
          unindexedFields: [{ match: "flamingo:pages/{pageId}", fields: ["body"] }],
          fullTextFields: [],
          vectorFields: [],
        },
        {
          rules: source,
          indexes: [],
          unindexedFields: [{ match: "flamingo:pages/{pageId}", fields: ["body"] }],
          fullTextFields: [],
          vectorFields: [],
        },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
