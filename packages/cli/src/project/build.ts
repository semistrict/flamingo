import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  FlamingoError,
  parseJsonc,
  SiteProjectManifestSchema,
  type SiteProjectManifest,
} from "@flamingo/protocol";
import { findManifestPath } from "./load.ts";

/** Read and parse `flamingo.jsonc` without requiring `site.dir` to exist on disk yet. */
export async function readProjectManifestOnly(dir: string): Promise<{
  manifestPath: string;
  manifest: SiteProjectManifest;
} | null> {
  const root = resolve(dir);
  const manifestPath = await findManifestPath(root);
  if (!manifestPath) return null;
  const raw = parseJsonc(await readFile(manifestPath, "utf8"), manifestPath);
  const parsed = SiteProjectManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new FlamingoError("INVALID_QUERY", `Invalid project manifest: ${issues}`, {
      hint: `Compare ${basename(manifestPath)} with the example that 'npx @semistrict/flamingo docs cli' has of it.`,
    });
  }
  return { manifestPath, manifest: parsed.data };
}

/**
 * Run `manifest.site.build` (when configured) inside `projectDir` to compile frontend source
 * files into `site.dir` (e.g. `dist/`) before serving in a local emulator or deploying.
 */
export async function runProjectSiteBuild(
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
        new FlamingoError("INTERNAL_ERROR", `Failed to run site.build command '${command}': ${err.message}`),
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
            `site.build command '${command}' exited with code ${code ?? "unknown"}.${tail ? `\n${tail}` : ""}`,
            {
              details: { command, exitCode: code },
              hint: "Fix the frontend build error or pass --no-build to skip running site.build.",
            },
          ),
        );
      }
    });
  });
}
