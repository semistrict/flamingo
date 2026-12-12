import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };

// Exercise the published package name and bin mapping away from the workspace.
// Offline mode prevents a previous registry release from masking a broken build.
const cwd = mkdtempSync(join(tmpdir(), "flamingo-package-"));
try {
  writeFileSync(join(cwd, "package.json"), '{"private":true}');
  execFileSync("pnpm", ["add", "--offline", resolve("dist/flamingo.tgz")], { cwd });
  const run = (...args: string[]) =>
    execFileSync("npx", ["--offline", "@semistrict/flamingo", ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, FLAMINGO_CONFIG_DIR: join(cwd, "config") },
      encoding: "utf8",
    });
  assert.equal(run("--version").trim(), pkg.version);
  assert.match(run("--help"), /Usage: npx @semistrict\/flamingo <command>/);
  assert.match(run("docs", "cli"), /npx @semistrict\/flamingo login --server/);
  assert.match(run("skill"), /npx @semistrict\/flamingo status/);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
