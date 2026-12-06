/**
 * Build the `flamingo` CLI as one self-contained executable with Bun (`bun build --compile`):
 * the runtime and every dependency are inside it, so it runs without Node or node_modules.
 *
 *   pnpm --filter @flamingo/cli build:bin          this machine        -> dist/flamingo
 *   pnpm --filter @flamingo/cli build:bin --all    every release target -> dist/flamingo-<os>-<arch>[.exe]
 *
 * Dependencies are installed with pnpm as usual; Bun is only the compiler.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { syncEmbeddedDocs } from "./sync-docs.ts";

/**
 * Release binary name suffix -> Bun target. x64 uses Bun's `baseline` builds, which run on any
 * x64 CPU (the default ones need AVX2). The musl build needs `libstdc++` and `libgcc` installed
 * (Alpine: `apk add libstdc++ libgcc`).
 */
const RELEASE_TARGETS: Record<string, string> = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64-baseline",
  "linux-arm64": "bun-linux-arm64",
  "linux-x64": "bun-linux-x64-baseline",
  "linux-x64-musl": "bun-linux-x64-musl-baseline",
  "windows-x64": "bun-windows-x64-baseline",
};

const root = fileURLToPath(new URL("..", import.meta.url));

function compile(release: string | undefined, workDir: string): void {
  const name = release ? `flamingo-${release}${release.startsWith("windows") ? ".exe" : ""}` : "flamingo";
  const args = ["build", join(root, "src/bin.ts"), "--compile", "--minify", "--outfile", join(root, "dist", name)];
  if (release) args.push(`--target=${RELEASE_TARGETS[release]}`);
  const { status } = spawnSync("bun", args, { cwd: workDir, stdio: "inherit" });
  if (status !== 0) process.exit(status ?? 1);
}

// Refresh embedded docs before compiling so the standalone binary is always up to date.
syncEmbeddedDocs();

// `bun build --compile` leaves a temporary `.<id>.bun-build` executable in its working
// directory (Bun 1.3): build from a scratch directory and delete it afterwards.
const workDir = mkdtempSync(join(tmpdir(), "flamingo-bin-"));
try {
  const releases = process.argv.includes("--all") ? Object.keys(RELEASE_TARGETS) : [undefined];
  for (const release of releases) compile(release, workDir);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
