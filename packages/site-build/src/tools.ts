import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { FlamingoError } from "@flamingo/protocol";

/** Vite and its plugins. */
export interface BuildTools {
  /** The directory whose `node_modules` has them. A build only reads it. */
  dir: string;
}

/** The files the CLI brings along: `package.json`, its lock file, and `flamingo/vite`. */
const BUNDLED = join(import.meta.dirname, "build-tools");
const SOURCE = join(import.meta.dirname, "..");
const isSource = existsSync(join(SOURCE, "tools", "package-lock.json"));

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
    for (const file of ["package.json", "package-lock.json"]) await copyFile(join(BUNDLED, file), join(unfinished, file));
    await npmInstall(unfinished);
    const flamingo = join(unfinished, "node_modules", "flamingo");
    await mkdir(flamingo, { recursive: true });
    await copyFile(join(BUNDLED, "flamingo-vite.js"), join(flamingo, "vite.js"));
    await writeFile(join(flamingo, "package.json"), JSON.stringify({ name: "flamingo", type: "module", exports: { "./vite": "./vite.js" } }));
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

/** Changes with any version among the tools, and with Flamingo's own plugins for them. */
async function revisionOf(dir: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of ["package-lock.json", "flamingo-vite.js"]) hash.update(await readFile(join(dir, file)));
  return hash.digest("hex").slice(0, 16);
}

function npmInstall(cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = (reason: string) =>
      reject(
        new FlamingoError("UPSTREAM_UNAVAILABLE", `Could not install what builds sites with npm: ${reason}`, {
          hint: "This happens once for each version of the CLI. It needs npm, which comes with Node.js, and a connection to the npm registry.",
        }),
      );
    // Only the packages of the lock file, by their checksums, and no script of theirs runs.
    const npm = spawn("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd,
      stdio: ["ignore", "ignore", "pipe"],
      shell: process.platform === "win32",
    });
    let output = "";
    npm.stderr.on("data", (chunk) => (output += String(chunk)));
    npm.once("error", (err) => failed(err.message));
    npm.once("close", (code) => (code === 0 ? resolve() : failed(output.trim().slice(-2_000) || `it exited with ${code}`)));
  });
}
