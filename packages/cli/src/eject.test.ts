import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseJsonc } from "@flamingo/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import cloudflare from "../../../apps/cloudflare/package.json" with { type: "json" };
import client from "../../client/package.json" with { type: "json" };
import react from "../../react/package.json" with { type: "json" };
import cli from "../package.json" with { type: "json" };
import { runCli } from "./cli.ts";
import { MDX_VERSIONS, ROUTES_VERSIONS, TOOL_VERSIONS } from "@flamingo/site-build/project";
import { TYPE_VERSIONS } from "./eject/files.ts";

let project: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "flamingo-eject-"));
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@flamingo.test", ...args], { cwd: project, encoding: "utf8" });

function write(files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
}

function commit(files: Record<string, string>): void {
  write(files);
  git("init", "-b", "main");
  git("add", "-A");
  git("commit", "-m", "First");
}

const read = (path: string) => readFileSync(join(project, path), "utf8");

async function eject(...args: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(["eject", ...args], {
    io: { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line), env: { ...process.env }, cwd: project },
  });
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

const APP = {
  "flamingo.jsonc": `{\n  "name": "Tasks & <more>",\n  // Who may do what\n  "rules": "flamingo.rules"\n}\n`,
  "flamingo.rules": "",
  "site/app.jsx": "export default () => <p>One</p>;\n",
};

describe("flamingo eject", () => {
  it("writes a project with packages and a build, and leaves the app alone", async () => {
    commit(APP);
    const { code, stdout } = await eject();
    expect(code).toBe(0);
    const result = JSON.parse(stdout) as { files: { path: string; change: string }[]; next: string[] };
    expect(result).toMatchObject({ ejected: true });
    expect(result.files).toEqual([
      { path: "package.json", change: "create" },
      { path: "vite.config.js", change: "create" },
      { path: "site/index.html", change: "create" },
      { path: "site/main.jsx", change: "create" },
      { path: "flamingo.jsonc", change: "edit" },
      { path: ".gitignore", change: "create" },
    ]);
    expect(result.next[0]).toBe("npm install");

    expect(git("diff", "--name-only").trim()).toBe("flamingo.jsonc");
    expect(git("ls-files", "--others", "--exclude-standard").trim().split("\n")).toEqual([
      ".gitignore", "package.json", "site/index.html", "site/main.jsx", "vite.config.js",
    ]);
    expect(read("flamingo.jsonc")).toContain("// Who may do what");
    expect(parseJsonc(read("flamingo.jsonc"))).toEqual({
      name: "Tasks & <more>",
      rules: "flamingo.rules",
      site: { dir: "dist", build: "vite build --logLevel warn" },
      dev: { command: "vite --port 5173 --strictPort", upstream: "http://localhost:5173" },
    });
    expect(JSON.parse(read("package.json"))).toMatchObject({
      dependencies: { flamingo: `npm:@semistrict/flamingo-react@${cli.version}`, react: expect.stringMatching(/^19\.\d+\.\d+$/) },
      devDependencies: TOOL_VERSIONS,
    });
    expect(read(".gitignore")).toBe("node_modules/\ndist/\n");
    expect(read("site/main.jsx")).toContain(`import App from "./app.jsx";`);
    expect(read("site/index.html")).toContain("<title>Tasks &amp; &lt;more></title>");
    expect(read("site/index.html")).toContain(`href="/__flamingo/ui.css"`);

    const again = await eject();
    expect(again.code).not.toBe(0);
    expect(again.stderr).toContain("already has a build of its own");
  });

  it("says with --dry-run what it would write, and writes nothing", async () => {
    commit(APP);
    const { code, stdout } = await eject("--dry-run");
    expect(code).toBe(0);
    const { dryRun, files } = JSON.parse(stdout) as { dryRun: boolean; files: unknown[] };
    expect({ dryRun, count: files.length }).toEqual({ dryRun: true, count: 6 });
    expect(git("status", "--porcelain")).toBe("");
  });

  it("finds names that are free, and a site directory that is not site/", async () => {
    commit({
      "flamingo.jsonc": `{ "site": { "dir": "web/app" }, "dev": { "users": [] } }`,
      ".gitignore": "/node_modules\n*.log",
      "dist/keep.txt": "",
      "web/app/app.jsx": APP["site/app.jsx"],
      "web/app/main.css": "",
    });
    expect((await eject()).code).toBe(0);
    expect(parseJsonc(read("flamingo.jsonc"))).toMatchObject({ site: { dir: "dist-2", build: "vite build --logLevel warn" }, dev: { users: [], command: expect.any(String) } });
    expect(read(".gitignore")).toBe("/node_modules\n*.log\ndist-2/\n");
    expect(read("web/app/index.html")).toContain(`src="/main-2.jsx"`);
    expect(read("web/app/main-2.jsx")).toContain("mount(App)");
    expect(read("vite.config.js")).toContain(`const site = "web/app";\nconst out = "dist-2";`);
  });

  it("gives a TypeScript project types from its packages, and keeps its own settings", async () => {
    commit({
      "flamingo.jsonc": "{}",
      "site/app.tsx": APP["site/app.jsx"],
      "tsconfig.json": `{\n  "extends": "./.flamingo/tsconfig.json",\n  "compilerOptions": {\n    "strict": false, // for now\n  },\n}\n`,
      ".flamingo/.gitignore": "*\n",
      ".flamingo/tsconfig.json": "{}",
      ".flamingo/types/react/index.d.ts": "",
    });
    expect((await eject()).code).toBe(0);
    expect(read("tsconfig.json")).toContain("// for now");
    const tsconfig = parseJsonc<{ compilerOptions: object }>(read("tsconfig.json"));
    expect(tsconfig).toMatchObject({ compilerOptions: { strict: false, jsx: "react-jsx", types: ["vite/client"] }, include: ["site"] });
    expect(tsconfig).not.toHaveProperty("extends");
    expect(JSON.parse(read("package.json"))).toMatchObject({ devDependencies: TYPE_VERSIONS });
    expect(readdirSync(join(project, "site")).sort()).toEqual(["app.tsx", "index.html", "main.tsx"]);
    expect(existsSync(join(project, ".flamingo"))).toBe(false);
  });

  it("compiles documents in MDX as Flamingo does, when there are any", async () => {
    commit({ "flamingo.jsonc": "{}", "site/app.mdx": "# Hello\n" });
    expect((await eject()).code).toBe(0);
    expect(read("site/main.jsx")).toContain("mount(documentPage(App));");
    expect(read("vite.config.js")).toMatch(/plugins: \[\s*documents\(\),[^\]]*react\(\{ compiler: true \}\)/);
    expect(JSON.parse(read("package.json"))).toMatchObject({ devDependencies: MDX_VERSIONS });
  });

  it("has a site of nothing but routes make them itself", async () => {
    commit({ "flamingo.jsonc": "{}", "site/routes/__root.jsx": "", "site/routes/index.jsx": "" });
    expect((await eject()).code).toBe(0);
    expect(read("site/main.jsx")).toContain('import App from "./app.jsx";');
    expect(read("site/app.jsx")).toContain('import { routeTree } from "./routeTree.gen";');
    expect(read("vite.config.js")).toContain('fileRoutes({ site, routeTree: "site/routeTree.gen.ts" })');
    expect(JSON.parse(read("package.json"))).toMatchObject({ devDependencies: ROUTES_VERSIONS });
  });

  it.each<[why: string, files: Record<string, string>, message: string, hint: string]>([
    ["there is no project", { "flamingo.jsonc": "" }, "There is no flamingo.jsonc", "eject <dir>"],
    ["it has a build", { "flamingo.jsonc": `{ "site": { "dir": "out", "build": "make" } }` }, "'site.build' in flamingo.jsonc is 'make'", "nothing to eject from"],
    ["it has a package.json", { "package.json": "{}" }, "already has a package.json", "delete it"],
    ["it has a Vite config", { "vite.config.ts": "" }, "already has a vite.config.ts", "Delete it"],
    ["there is no app", { "site/app.jsx": "", "site/index.html": "<p>" }, "there is no app.jsx, app.tsx, app.mdx or routes/__root.jsx in site/", "plain HTML"],
    ["a page takes the app's place", { "site/index.html": "<p>" }, "has both site/index.html and site/app.jsx", "commit it"],
    ["the site is the whole project", { "flamingo.jsonc": `{ "site": { "dir": "." } }`, "app.jsx": APP["site/app.jsx"] }, "a directory of its own", "site/"],
    ["site.ignore would leave out the build", { "flamingo.jsonc": `{ "site": { "ignore": ["assets"] } }` }, "such as assets/index.js", "more exactly"],
  ])("refuses when %s", async (_why, files, message, hint) => {
    const wanted = Object.entries({ ...APP, ...files }).filter(([path, text]) => text !== "" || path === "vite.config.ts");
    commit(Object.fromEntries(wanted));
    const { code, stderr } = await eject();
    expect(code).not.toBe(0);
    expect(stderr).toContain(message);
    expect(stderr.slice(stderr.indexOf("Hint:"))).toContain(hint);
    expect(git("status", "--porcelain")).toBe("");
  });

  it("refuses when Git could not undo it", async () => {
    write(APP);
    expect((await eject()).stderr).toContain("no commit yet");
    commit({});
    write({ "site/new.jsx": "" });
    const { stderr } = await eject();
    expect(stderr).toContain("There are uncommitted changes");
    expect(stderr).toContain("site/new.jsx");
    expect(existsSync(join(project, "package.json"))).toBe(false);
  });

  it("writes the versions this Flamingo is made with", () => {
    // `flamingo/react` and the client are released with the CLI, at its version.
    expect([react.version, client.version]).toEqual([cli.version, cli.version]);
    expect(cloudflare.devDependencies).toMatchObject(TOOL_VERSIONS);
    expect(react.devDependencies).toMatchObject(TYPE_VERSIONS);
  });
});
