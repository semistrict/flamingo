import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { FlamingoError } from "@flamingo/protocol";

/** Vite with its plugins, and TypeScript. */
export interface BuildTools {
  /** The directory whose `node_modules` has them. A build only reads it. */
  dir: string;
}

/** The files the CLI brings along: `package.json` with what pnpm needs, and in `flamingo/` what builds need of that package. */
const BUNDLED = join(import.meta.dirname, "build-tools");
const SOURCE = join(import.meta.dirname, "..");
const isSource = existsSync(join(SOURCE, "tools", "pnpm-lock.yaml"));

let installing: Promise<BuildTools> | undefined;

/**
 * The tools, installed the first time a site is built with this version of the CLI: they take much
 * more room than the CLI itself, and most of its commands need none of them.
 */
export function buildTools(): Promise<BuildTools> {
  // In this repository they are packages of this one.
  if (isSource) return Promise.resolve({ dir: SOURCE });
  return (installing ??= install().catch((err: unknown) => {
    installing = undefined;
    throw err;
  }));
}

async function install(): Promise<BuildTools> {
  const name = `${await revisionOf(BUNDLED)}-${process.platform}-${process.arch}`;
  const caches = [process.env.FLAMINGO_BUILD_TOOLS_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "flamingo", "build-tools"), ownTempCache()];
  for (const cache of caches) {
    const dir = join(cache, name);
    if (existsSync(dir) && (cache === caches[0] || (await isOurs(cache)))) return { dir };
  }

  const { cache, unfinished } = await placeToInstall(caches);
  const dir = join(cache, name);
  try {
    console.error("Installing Vite and React's compiler to build sites with. This happens once for each version of the CLI.");
    await cp(BUNDLED, unfinished, { recursive: true });
    await pnpmInstall(unfinished, cache === caches[0] ? null : join(cache, "pnpm"));
    await rename(join(unfinished, "flamingo"), join(unfinished, "node_modules", "flamingo"));
    await rename(unfinished, dir).catch((err: unknown) => {
      if (!existsSync(dir)) throw err;
    });
  } finally {
    await rm(unfinished, { recursive: true, force: true });
  }
  return { dir };
}

/** For when nothing may be written to the user's cache, as in the sandbox of a coding agent. */
const ownTempCache = () => join(tmpdir(), `flamingo-build-tools-${process.getuid?.() ?? "user"}`);

/** An empty directory in the first of `caches` that may be written to. Tools get their name once they are complete, whoever else installs them at the same time. */
async function placeToInstall(caches: readonly string[]): Promise<{ cache: string; unfinished: string }> {
  let refused: unknown;
  for (const cache of caches) {
    try {
      await mkdir(cache, { recursive: true, mode: 0o700 });
      if (cache === caches[0] || (await isOurs(cache))) return { cache, unfinished: await mkdtemp(join(cache, "installing-")) };
    } catch (err) {
      if (!["EACCES", "EPERM", "EROFS"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      refused = err;
    }
  }
  throw new FlamingoError("UPSTREAM_UNAVAILABLE", `There is no place to install what builds sites: ${refused instanceof Error ? refused.message : caches.join(", ")}`, {
    hint: "Set FLAMINGO_BUILD_TOOLS_DIR to a directory that this process may write to.",
    cause: refused,
  });
}

/** Whether nobody else can have put anything there: what is in it runs as this user, and others may write to the temp directory. */
async function isOurs(dir: string): Promise<boolean> {
  if (!process.getuid) return true;
  const { uid, mode } = await lstat(dir);
  return uid === process.getuid() && (mode & 0o022) === 0;
}

/** Changes with any version among the tools, and with what Flamingo adds to them. */
async function revisionOf(dir: string): Promise<string> {
  const hash = createHash("sha256");
  const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  for (const file of files.sort()) hash.update(await readFile(file));
  return hash.digest("hex").slice(0, 16);
}

/** For whoever has no pnpm, or one from before it kept its settings in `pnpm-workspace.yaml`. */
const PNPM_VERSION = "10.34.0";

/** Installs the packages of the lock file, by their checksums, and lets no script of theirs run. */
async function pnpmInstall(cwd: string, store: string | null): Promise<void> {
  const own = await run("pnpm", ["--version"], { cwd });
  const [command, ...args] = own.ok && Number.parseInt(own.output, 10) >= 10 ? ["pnpm"] : ["npx", "--yes", `pnpm@${PNPM_VERSION}`];
  const { ok, output } = await run(command!, [...args, "install", "--frozen-lockfile", "--ignore-scripts", ...(store ? ["--store-dir", store] : [])], {
    cwd,
    // Where the store has to be elsewhere, npm's cache does too.
    env: { ...process.env, CI: "true", ...(store ? { npm_config_cache: `${store}-npx` } : {}) },
  });
  if (ok) return;
  throw new FlamingoError("UPSTREAM_UNAVAILABLE", `Could not install what builds sites with pnpm: ${output.trim().slice(-2_000)}`, {
    hint: "This happens once for each version of the CLI. It needs a connection to the npm registry, and pnpm, or npm (which comes with Node.js) to get it with.",
  });
}

function run(command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += String(chunk)));
    child.once("error", (err) => resolve({ ok: false, output: err.message }));
    child.once("close", (code) => resolve({ ok: code === 0, output: output || `it exited with ${code}` }));
  });
}
