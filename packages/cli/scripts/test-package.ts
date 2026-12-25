import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };

// Exercise the published package name and bin mapping away from the workspace.
// Offline mode prevents a previous registry release from masking a broken build.
const cwd = mkdtempSync(join(tmpdir(), "flamingo-package-"));
try {
  writeFileSync(join(cwd, "package.json"), '{"private":true}');
  execFileSync("pnpm", ["add", "--offline", resolve("dist/flamingo.tgz")], { cwd });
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
  assert.equal(run("--version").trim(), pkg.version);
  assert.match(run("--help"), /Usage: npx @semistrict\/flamingo <command>/);
  assert.match(run("docs", "cli"), /npx @semistrict\/flamingo login --server/);
  assert.match(run("skill"), /npx @semistrict\/flamingo status/);
  assert.match(run("init", "--list-templates"), /^app .*\n(.*\n)*explainer-doc /m);
  run("init", "my-doc", "--template", "explainer-doc");
  assert.match(readFileSync(join(cwd, "my-doc", "flamingo.jsonc"), "utf8"), /"name": "my-doc"/);

  // An app in built-in React: the compiler, React for its pages, and its types come with the package.
  const { files } = JSON.parse(run("init", "my-app")) as { files: string[] };
  assert.ok(files.includes("site/app.jsx"));
  assert.ok(existsSync(join(cwd, "my-app/.flamingo/types/react/index.d.ts")));
  await checkApp(join(cwd, "my-app"));
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

/** Serve the app in `dir` with the package's `flamingo dev`, and load everything its page starts with. */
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
    const sources = await Promise.all(modules.map(load));
    assert.ok(sources.some((source) => source.includes("function AddItem")));
  } finally {
    dev.kill("SIGINT");
    await exited;
  }
}
