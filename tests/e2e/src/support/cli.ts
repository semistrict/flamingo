import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { REPO_DIR, run } from "./worker-process.ts";

/** The CLI as published: one bundled file, which global setup builds. */
export const CLI = path.join(REPO_DIR, "packages/cli/dist/flamingo.js");

/** Tests start the CLI many times over: keep its compiled code between starts. */
const COMPILE_CACHE = path.join(REPO_DIR, "packages/cli/dist/.compile-cache");

/** Its environment, for those who start it themselves: the tools it builds sites with are installed once for all tests. */
export const CLI_ENV = {
  NODE_COMPILE_CACHE: COMPILE_CACHE,
  FLAMINGO_BUILD_TOOLS_DIR: path.join(REPO_DIR, "packages/cli/node_modules/.flamingo-build-tools"),
};

export async function buildCli(logFile: string): Promise<void> {
  await run("node", ["scripts/build.ts"], { cwd: path.join(REPO_DIR, "packages/cli"), logFile });
}

/** Run the CLI with exactly this environment, and return what it printed. Rejects with its errors if it fails. */
export async function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...args], {
    env: { ...CLI_ENV, ...env },
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}
