import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseJsonc } from "@flamingo/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.ts";
import { initProject, listTemplates, loadProject, loadSeedDocuments, validateProjectOffline } from "./project.ts";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "flamingo-templates-"));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

async function run(args: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    io: {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      env: { FLAMINGO_CONFIG_DIR: join(tmpDir, "config") },
      cwd: tmpDir,
    },
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

describe("flamingo init --template", () => {
  it("lists every template with a line on each, starters first", async () => {
    const { code, stdout } = await run(["init", "--list-templates"]);
    expect(code).toBe(0);
    const lines = stdout.split("\n");
    expect(lines.map((line) => line.split(/ {2,}/)[0]).slice(0, 3)).toEqual(["app", "page", "data"]);
    expect(lines.map((line) => line.split(/ {2,}/)[0])).toEqual(
      expect.arrayContaining(["agent-board", "charts", "explainer-doc", "issue-tracker", "polls"]),
    );
    for (const line of lines) expect(line).toMatch(/^[a-z-]+ {2,}\S.{10,}/);
  });

  it("makes a valid project of its own from every template", async () => {
    await Promise.all(
      (await listTemplates()).map(async ({ name }) => {
        const dir = join(tmpDir, name);
        await initProject(dir, { name: `my "${name}"`, template: name });
        const manifest = parseJsonc<Record<string, unknown>>(await readFile(join(dir, "flamingo.jsonc"), "utf8"));
        expect(manifest, name).toMatchObject({ name: `my "${name}"` });
        // The template's description is not the new project's.
        expect(manifest, name).not.toHaveProperty("description");
        const validation = await validateProjectOffline(dir);
        expect(validation.rules, name).toMatchObject({ valid: true });
        const { seedPath } = await loadProject(dir);
        if (seedPath) expect((await loadSeedDocuments(seedPath)).length, name).toBeGreaterThan(0);
      }),
    );
  });

  it("starts a page that stores nothing without a collection anyone can write", async () => {
    const { code, stdout } = await run(["init", "my-page", "--template", "page"]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ template: "page", next: expect.arrayContaining(["cd my-page"]) });
    expect(await readFile(join(tmpDir, "my-page", "flamingo.rules"), "utf8")).not.toMatch(/^\s*(match|allow)\b/m);
  });

  it("offers the sample data of a template that has some", async () => {
    const { stdout } = await run(["init", "my-doc", "--template", "explainer-doc"]);
    expect((JSON.parse(stdout) as { next: string[] }).next.at(-1)).toBe(
      "npx @semistrict/flamingo deploy --create --seed",
    );
  });

  it("says when a template needs a deployed site to work", async () => {
    const next = async (template: string) =>
      (JSON.parse((await run(["init", `my-${template}`, "--template", template])).stdout) as { next: string[] }).next;
    expect((await next("polls")).join("\n")).toContain("run only once it is deployed");
    expect((await next("explainer-doc")).join("\n")).not.toContain("run only once it is deployed");
  });

  it("makes a project with no page for --no-site, which --template contradicts", async () => {
    const { stdout } = await run(["init", "my-data", "--no-site"]);
    const made = JSON.parse(stdout) as { template: string; files: string[] };
    expect(made).toMatchObject({ template: "data", files: ["flamingo.jsonc", "flamingo.rules"] });
    const both = await run(["init", "other", "--no-site", "--template", "page"]);
    expect(both.code).not.toBe(0);
    expect(both.stderr).toContain("not both");
  });

  it("names the templates there are when asked for one there is not", async () => {
    const { code, stderr } = await run(["init", "x", "--template", "nope"]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("There is no project template 'nope'.");
    expect(stderr).toContain("--list-templates");
  });
});
