import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
