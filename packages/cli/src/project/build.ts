import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DatabaseProjectManifestSchema,
  FlamingoError,
  parseJsonc,
  type DatabaseProjectManifest,
} from "@flamingo/protocol";
import { findManifestPath } from "./load.ts";

/** Read and parse `flamingo.jsonc` without requiring `pages.dir` to exist on disk yet. */
export async function readProjectManifestOnly(dir: string): Promise<{
  manifestPath: string;
  manifest: DatabaseProjectManifest;
} | null> {
  const root = resolve(dir);
  const manifestPath = await findManifestPath(root);
  if (!manifestPath) return null;
  const raw = parseJsonc(await readFile(manifestPath, "utf8"), manifestPath);
  const parsed = DatabaseProjectManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new FlamingoError("INVALID_QUERY", `Invalid project manifest: ${issues}`);
  }
  return { manifestPath, manifest: parsed.data };
}

/**
 * Run `manifest.pages.build` (when configured) inside `projectDir` to compile frontend source
 * files into `pages.dir` (e.g. `dist/`) before syncing to a local emulator or production.
 */
export async function runProjectPagesBuild(
  projectDir: string,
  command: string,
  options: {
    env?: Record<string, string | undefined>;
    onOutput?: (line: string) => void;
  } = {},
): Promise<void> {
  const cwd = resolve(projectDir);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let combined = "";
    const handleChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      combined += text;
      if (options.onOutput) {
        for (const line of text.split(/\r?\n/)) {
          if (line) options.onOutput(line);
        }
      }
    };
    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);
    child.once("error", (err) => {
      rejectPromise(
        new FlamingoError("INTERNAL_ERROR", `Failed to run pages.build command '${command}': ${err.message}`),
      );
    });
    child.once("close", (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        const tail = combined.trim().split(/\r?\n/).slice(-20).join("\n");
        rejectPromise(
          new FlamingoError(
            "INTERNAL_ERROR",
            `pages.build command '${command}' exited with code ${code ?? "unknown"}.${tail ? `\n${tail}` : ""}`,
            {
              details: { command, exitCode: code },
              hint: "Fix the frontend build error or pass --no-build to skip running pages.build.",
            },
          ),
        );
      }
    });
  });
}
