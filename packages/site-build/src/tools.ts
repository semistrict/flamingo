import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { FlamingoError } from "@flamingo/protocol";

/** Where Vite and its plugins are. A directory made in `workDir` finds them as packages. */
export interface BuildTools {
  dir: string;
  workDir: string;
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
  if (isSource) return Promise.resolve({ dir: SOURCE, workDir: join(SOURCE, "node_modules", ".flamingo") });
  return (installing ??= install().catch((err: unknown) => {
    installing = undefined;
    throw err;
  }));
}

async function install(): Promise<BuildTools> {
  const cache = process.env.FLAMINGO_BUILD_TOOLS_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "flamingo", "build-tools");
  const dir = join(cache, `${await revisionOf(BUNDLED)}-${process.platform}-${process.arch}`);
  const tools = { dir, workDir: join(dir, "work") };
  if (existsSync(dir)) return tools;

  console.error("Installing Vite and React's compiler to build sites with. This happens once for each version of the CLI.");
  await mkdir(cache, { recursive: true });
  // Complete, or not there at all, whoever else installs them at the same time.
  const unfinished = await mkdtemp(join(cache, "installing-"));
  try {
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
  return tools;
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
