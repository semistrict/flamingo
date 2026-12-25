import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Built-in React as `packages/react` builds it: the files Flamingo serves, and `manifest.json`. */
const PACKAGES = resolve(import.meta.dirname, "../../../packages");
const DIST = join(PACKAGES, "react/dist-react");
const MANIFEST = join(DIST, "manifest.json");
/** What it is built from, besides installed packages. */
const SOURCES = ["react/src", "react/scripts", "react/package.json", "client/src", "protocol/src"];

/** Build `packages/react`, unless nothing has changed since it was built. */
function buildReactPackage(): void {
  if (existsSync(MANIFEST)) {
    const builtAt = statSync(MANIFEST).mtimeMs;
    if (SOURCES.every((source) => changedAt(join(PACKAGES, source)) <= builtAt)) return;
  }
  execFileSync("node", ["scripts/build.ts"], { cwd: join(PACKAGES, "react"), stdio: "inherit" });
}

function changedAt(path: string): number {
  if (!statSync(path).isDirectory()) return statSync(path).mtimeMs;
  const entries = readdirSync(path, { recursive: true, encoding: "utf8" });
  return Math.max(statSync(path).mtimeMs, ...entries.map((entry) => statSync(join(path, entry)).mtimeMs));
}

/** Write to `file` which of built-in React's files a page loads (`src/sites/react-runtime.ts` reads it). */
export function writeReactManifest(file: string): void {
  buildReactPackage();
  mkdirSync(dirname(file), { recursive: true });
  copyFileSync(MANIFEST, file);
}

/** Put the files themselves in `dir`, and nothing else. */
export function copyReactFiles(dir: string): void {
  buildReactPackage();
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const entry of readdirSync(DIST)) {
    if (entry.endsWith(".js") || entry.startsWith("icons-")) cpSync(join(DIST, entry), join(dir, entry), { recursive: true });
  }
}
