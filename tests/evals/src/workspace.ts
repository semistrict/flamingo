import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { World } from "./world.ts";

/** This checkout, which holds the graders: agents may not read it. */
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** The CLI as npm installs it: beside `flamingo.js`, what `dev` serves and builds React sites with, and the templates. */
const PACKAGED_CLI = join(REPO_ROOT, "packages/cli/dist");

/** What an agent inherits of the caller's environment: enough to run and sign in, and nothing that tells it about this machine's projects. */
const INHERITED = [
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

/** An empty project directory, on a machine whose Flamingo CLI is this checkout's and is signed in to the trial's Flamingo. */
export interface Workspace {
  /** Where the agent works. */
  projectDir: string;
  /** The trial's own temp directory: in a shared one, agents find what earlier trials left. */
  tempDir: string;
  /** Where the CLI keeps its own files (sign-in, the `dev` emulator's data). */
  stateDir: string;
  env: Record<string, string>;
  mcp: { url: string; token: string };
  /** Ends what the agent left running (`flamingo dev`, a browser) and deletes its files. */
  remove(): Promise<void>;
}

export async function createWorkspace(world: World): Promise<Workspace> {
  // Not os.tmpdir(), which is too long on macOS (see MAX_TEMP_DIR_LENGTH). The real path, because
  // sandboxes compare paths after resolving links, and macOS's /tmp is one.
  const root = await realpath(await mkdtemp("/tmp/flamingo-"));
  const makeDir = async (name: string) => {
    const dir = join(root, name);
    await mkdir(dir);
    return dir;
  };
  const [projectDir, tempDir, binDir, stateDir, shellDir] = await Promise.all([
    makeDir("project"),
    makeDir("t"),
    makeDir("bin"),
    makeDir("state"),
    makeDir("shell"),
  ]);

  await cp(PACKAGED_CLI, binDir, { recursive: true, mode: constants.COPYFILE_FICLONE, filter: (path) => basename(path) !== "flamingo.tgz" });
  await writeScript(join(binDir, "flamingo"), `exec "${process.execPath}" "${join(binDir, "flamingo.js")}" "$@"`);
  await writeScript(join(binDir, "npx"), NPX_SHIM.replaceAll("$BIN", binDir));

  // Login shells rebuild PATH from the system's defaults, which would bring back the machine's npx.
  const restorePath = `export PATH="${binDir}${delimiter}$PATH"\n`;
  await Promise.all([".zshenv", ".zprofile", ".zshrc"].map((file) => writeFile(join(shellDir, file), restorePath)));
  const gitConfig = join(stateDir, "gitconfig");
  await writeFile(gitConfig, "[user]\n\tname = Local Owner\n\temail = owner@local.flamingo\n[init]\n\tdefaultBranch = main\n");

  const { url, orgId, asUser } = world.emulator;
  const token = asUser("owner").oauthToken;
  const inherited = Object.fromEntries(
    INHERITED.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])),
  );
  return {
    projectDir,
    tempDir,
    stateDir,
    env: {
      ...inherited,
      TMPDIR: tempDir,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      ZDOTDIR: shellDir,
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      FLAMINGO_URL: url,
      FLAMINGO_ORG_ID: orgId,
      FLAMINGO_TOKEN: token,
      FLAMINGO_CONFIG_DIR: join(stateDir, "config"),
      FLAMINGO_EMULATOR_HOME: join(stateDir, "emulator"),
      // Installed by the first trial that builds a site, as a user's first build does.
      FLAMINGO_BUILD_TOOLS_DIR: join(REPO_ROOT, "packages/cli/node_modules/.flamingo-build-tools"),
    },
    mcp: { url: `${url}/mcp`, token },
    async remove() {
      // By the workspace's unique path in their command lines: agents start background commands in
      // process groups of their own, which outlive the agent's.
      spawnSync("pkill", ["-KILL", "-f", root]);
      await rm(root, { recursive: true, force: true });
    },
  };
}

/**
 * Flamingo's own guidance has agents run `npx @semistrict/flamingo`, which would fetch the
 * published CLI. This `npx` runs the one under test instead, and leaves every other package alone.
 */
const NPX_SHIM = `position=0
for arg in "$@"; do
  position=$((position + 1))
  case "$arg" in
    @semistrict/flamingo|@semistrict/flamingo@*|--package=@semistrict/flamingo|--package=@semistrict/flamingo@*)
      shift "$position"
      # npx --package @semistrict/flamingo flamingo …
      if [ "$1" = flamingo ]; then shift; fi
      exec "$BIN/flamingo" "$@" ;;
    -*) ;;
    *) break ;;
  esac
done
exec "${join(dirname(process.execPath), "npx")}" "$@"`;

async function writeScript(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
}
