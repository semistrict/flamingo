import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

/** The CLI under test, from its sources: it builds sites with this repository's own packages. */
export const CLI = fileURLToPath(import.meta.resolve("@flamingo/cli/bin"));
/** The same as npm installs it, which agents get: beside `flamingo.js`, what `dev` serves and builds React sites with, and the templates. */
export const PACKAGED_CLI = fileURLToPath(new URL("../../../packages/cli/dist", import.meta.url));

/**
 * Where the packaged CLI has what it builds sites with. Agents may read it, unlike this repository, and it
 * outlives a run.
 */
export const BUILD_TOOLS_DIR = join(tmpdir(), "flamingo-evals-build-tools");

/** Install that, as a user's first build does: the agents' sandbox keeps them from the npm registry. */
export async function installBuildTools(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "flamingo-evals-first-build-"));
  const git = (...args: string[]) => run("git", ["-c", "user.name=Eval", "-c", "user.email=eval@local.flamingo", ...args], { cwd: dir });
  try {
    await mkdir(join(dir, "site"));
    await writeFile(join(dir, "flamingo.jsonc"), "{}");
    await writeFile(join(dir, "site/app.jsx"), "export default () => <p>Hello</p>;\n");
    await git("init", "--quiet");
    await git("add", "-A");
    await git("commit", "--quiet", "--no-gpg-sign", "--no-verify", "-m", "first");
    await run(process.execPath, [join(PACKAGED_CLI, "flamingo.js"), "deploy", dir, "--create", "--dry-run"], { env: { ...process.env, FLAMINGO_BUILD_TOOLS_DIR: BUILD_TOOLS_DIR } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
