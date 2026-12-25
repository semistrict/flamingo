// Builds the compiler (the Rust crate in this package: oxc, for wasm) into `wasm/`, which is not
// committed: `compiler.wasm`, its wasm-bindgen glue `compiler-glue.js` (+ `.d.ts`), and
// `inputs.sha256`, the hash of the sources it was built from. A build whose sources have not
// changed since does nothing, so whatever needs the wasm builds it first: this package's
// `typecheck` and `test`, and the Worker's Vite build (`./vite.ts`).
//
// Needs the toolchain `rust-toolchain.toml` pins and wasm-pack: `scripts/install-toolchain.sh`.
// Run: pnpm --filter @flamingo/code-compiler build [--force]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const wasmDir = join(root, "wasm");
const stamp = join(wasmDir, "inputs.sha256");

/** What the wasm is built from (files, and every file under directories): changing one rebuilds it. */
const INPUTS = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "src", "compiler.js", "isolate.js", "build.ts", "scripts/install-toolchain.sh"];

function inputFiles(): string[] {
  return INPUTS.flatMap((input) => {
    const path = join(root, input);
    return input.includes(".")
      ? [path]
      : readdirSync(path, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => join(entry.parentPath, entry.name));
  }).sort();
}

/** The hash of the compiler's sources, as `wasm/inputs.sha256` records it. */
export function compilerInputsHash(): string {
  const hash = createHash("sha256");
  for (const file of inputFiles()) {
    hash.update(`${relative(root, file)}\0`);
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** The glue, whose `initSync` starts a new instance each time: `compiler.js` replaces one that crashed. */
function restartable(glue: string): string {
  const onlyOnce = /(function initSync\(module\) \{\n)\s*if \(wasm !== undefined\) return wasm;\n/;
  if (!onlyOnce.test(glue)) throw new Error("wasm-bindgen's initSync has changed: see restartable() in packages/code-compiler/build.ts");
  return glue.replace(onlyOnce, "$1");
}

/** Builds the wasm unless it is built from the current sources already (or `force`). */
export function buildCompiler({ force = false }: { force?: boolean } = {}): void {
  const inputs = compilerInputsHash();
  if (!force && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === inputs) return;

  console.log("@flamingo/code-compiler: building the compiler's wasm (oxc, Rust)");
  const out = mkdtempSync(join(tmpdir(), "flamingo-code-compiler-"));
  try {
    try {
      execFileSync("wasm-pack", ["build", "--release", "--target", "web", "--no-pack", "--out-dir", out, "--out-name", "compiler"], {
        cwd: root,
        stdio: "inherit",
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          "Building @flamingo/code-compiler's wasm needs Rust and wasm-pack: run packages/code-compiler/scripts/install-toolchain.sh",
        );
      }
      throw error;
    }
    // The stamp goes last and only once everything else is in place, so a failed build rebuilds.
    rmSync(wasmDir, { recursive: true, force: true });
    mkdirSync(wasmDir);
    copyFileSync(join(out, "compiler_bg.wasm"), join(wasmDir, "compiler.wasm"));
    writeFileSync(join(wasmDir, "compiler-glue.js"), restartable(readFileSync(join(out, "compiler.js"), "utf8")));
    copyFileSync(join(out, "compiler.d.ts"), join(wasmDir, "compiler-glue.d.ts"));
    writeFileSync(stamp, `${inputs}\n`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  buildCompiler({ force: process.argv.includes("--force") });
}
