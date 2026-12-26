import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };

// Exercise the published package name and bin mapping away from the workspace.
// Offline mode prevents a previous registry release from masking a broken build.
const cwd = mkdtempSync(join(tmpdir(), "flamingo-package-"));
const run = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync("npx", ["--offline", "@semistrict/flamingo", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      FLAMINGO_CONFIG_DIR: join(cwd, "config"),
      npm_config_update_notifier: "false",
    },
    encoding: "utf8",
  });
  assert.equal(status, 0, stderr);
  // No noise beside the output, such as Node's warning about an experimental module.
  assert.equal(stderr, "");
  return stdout;
};

try {
  writeFileSync(join(cwd, "package.json"), '{"private":true}');
  execFileSync("pnpm", ["add", "--offline", resolve("dist/flamingo.tgz")], { cwd });
  assert.equal(run("--version").trim(), pkg.version);
  assert.match(run("--help"), /Usage: npx @semistrict\/flamingo <command>/);
  assert.match(run("docs", "cli"), /npx @semistrict\/flamingo login --server/);
  assert.match(run("skill"), /npx @semistrict\/flamingo status/);
  assert.match(run("init", "--list-templates"), /^app .*\n(.*\n)*explainer-doc /m);
  run("init", "my-doc", "--template", "explainer-doc");
  assert.match(readFileSync(join(cwd, "my-doc", "flamingo.jsonc"), "utf8"), /"name": "my-doc"/);

  // An app in built-in React: React for its pages and its types come with the package, and the first
  // build installs what it is built with, from the registry.
  const { files } = JSON.parse(run("init", "my-app")) as { files: string[] };
  assert.ok(files.includes("pages/index.tsx"));
  assert.ok(existsSync(join(cwd, "my-app/.flamingo/types/react/index.d.ts")));
  await checkApp(join(cwd, "my-app"));
  checkDocument(join(cwd, "my-pages"));
  checkWithoutCache(join(cwd, "my-pages"));
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

/** Build an app with a document in MDX, which takes tools of its own. Its directory goes without saying. */
function checkDocument(dir: string): void {
  const files = {
    "flamingo.jsonc": "{}",
    "pages/index.jsx": `import { createFileRoute } from "flamingo/router";\nimport About from "@/about.mdx";\nexport const Route = createFileRoute("/")({ component: () => <About /> });\n`,
    "about.mdx": "# About\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], { cwd: dir });
  git("init", "--quiet", "-b", "main");
  git("add", "-A");
  git("commit", "--quiet", "--no-gpg-sign", "-m", "pages");
  const { validation } = JSON.parse(run("deploy", dir, "--create", "--dry-run")) as { validation: { site: { app: string } } };
  assert.equal(validation.site.app, "index.jsx");
}

/** Build where the user's cache can only be read, as in the sandbox of a coding agent: with the tools in it, and without. */
function checkWithoutCache(dir: string): void {
  const cli = join(cwd, "node_modules/@semistrict/flamingo/flamingo.js");
  const temp = join(cwd, "temp");
  mkdirSync(temp);
  const build = (HOME: string) =>
    execFileSync(process.execPath, [cli, "deploy", dir, "--create", "--dry-run"], {
      env: { PATH: process.env.PATH, HOME, TMPDIR: temp, FLAMINGO_CONFIG_DIR: join(cwd, "config"), npm_config_cache: join(cwd, ".npm") },
      stdio: ["ignore", "ignore", "pipe"],
    });
  const cache = join(cwd, ".cache/flamingo/build-tools");
  const [tools] = readdirSync(cache);
  const readOnly = [join(cache, tools!, "node_modules"), join(cache, tools!), cache];
  for (const path of readOnly) chmodSync(path, 0o555);
  try {
    build(cwd);
    assert.deepEqual(readdirSync(temp), []);
  } finally {
    for (const path of readOnly) chmodSync(path, 0o755);
  }

  const home = join(cwd, "read-only");
  mkdirSync(home, { mode: 0o555 });
  build(home);
  assert.ok(readdirSync(temp).some((name) => name.startsWith("flamingo-build-tools-")));
}

/** Serve the app in `dir` with the package's `flamingo dev`, and load everything its page starts with, and the pages in files of their own. */
async function checkApp(dir: string): Promise<void> {
  const cli = join(cwd, "node_modules/@semistrict/flamingo/flamingo.js");
  const dev = spawn(process.execPath, [cli, "dev", dir, "--port", "0", "--data-dir", join(cwd, "data")], {
    env: { PATH: process.env.PATH, HOME: cwd, FLAMINGO_CONFIG_DIR: join(cwd, "config") },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(dev, "exit");
  try {
    let output = "";
    for await (const chunk of dev.stdout) {
      output += String(chunk);
      if (output.trimEnd().endsWith("\n}")) break;
    }
    const { url, siteUrl } = JSON.parse(output) as { url: string; siteUrl: string };
    const load = async (path: string) => {
      const response = await fetch(new URL(path, url));
      assert.equal(response.status, 200, path);
      return response.text();
    };
    const page = /data-src="([^"]+)"/.exec(await load(siteUrl))![1]!;
    const html = await load(page);
    const modules = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)"/g)].map(([, path]) => path!);
    assert.ok(modules.some((path) => path.startsWith("/__flamingo/react/")), html);
    /** The pages that a file of the site's loads once somebody opens them. */
    const pagesOf = async (path: string) =>
      [...(await load(path)).matchAll(/import\(["'`]([^"'`]+)["'`]\)/g)].map(([, page]) => new URL(page!, new URL(path, url)).pathname);
    const pages = await Promise.all(modules.filter((path) => !path.startsWith("/__flamingo/")).map(pagesOf));
    const sources = await Promise.all([...modules, ...pages.flat()].map(load));
    assert.ok(sources.some((source) => source.includes("Add the first one above.")));
  } finally {
    dev.kill("SIGINT");
    await exited;
  }
}
