/** Installs the built package away from the workspace, then loads it and type-checks a program that uses it. */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };

const PACKAGE = resolve(import.meta.dirname, "..");
const cwd = mkdtempSync(join(tmpdir(), "flamingo-client-package-"));
try {
  const run = (command: string, ...args: string[]) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  execFileSync("pnpm", ["pack", "--out", join(cwd, "client.tgz")], { cwd: join(PACKAGE, "dist-package"), stdio: "ignore" });
  writeFileSync(join(cwd, "package.json"), '{"private":true,"type":"module"}');
  run("pnpm", "add", "--prefer-offline", "./client.tgz");

  writeFileSync(
    join(cwd, "use.ts"),
    `import { createClient, isFlamingoError, op } from "@semistrict/flamingo-client";
import pkg from "@semistrict/flamingo-client/package.json" with { type: "json" };

const db = createClient({ url: "http://127.0.0.1:1", orgId: "org_1", siteId: "site_1", getToken: () => "token" });
export const load = async (): Promise<string> => (await db.collection("events").create({ at: op.serverTimestamp() })).id;
// @ts-expect-error: the types are there, not \`any\`
export const wrong: number = db;
console.log(pkg.version, typeof load, isFlamingoError(new Error("other")));
`,
  );
  // capnweb's own types do not pass without `skipLibCheck`.
  const options = { strict: true, skipLibCheck: true, noEmit: true, module: "nodenext", target: "es2024", lib: ["ES2024", "ESNext.Disposable", "DOM"], types: [] };
  writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: options, include: ["use.ts"] }));
  run(join(PACKAGE, "../declarations/node_modules/.bin/tsc"), "-p", ".");
  assert.equal(run("node", "--experimental-strip-types", "--no-warnings", "use.ts").trim(), `${pkg.version} function false`);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
