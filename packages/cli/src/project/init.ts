import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { FlamingoError, PROJECT_MANIFEST_FILENAME } from "@flamingo/protocol";
import { installPushHook } from "../git/push-hook.ts";
import { readProjectManifestOnly } from "./build.ts";
import { writeEditorTypes } from "./editor-types.ts";
import { fileExists, findManifestPath } from "./load.ts";
import { DEFAULT_TEMPLATE, readTemplate } from "./templates.ts";
import type { InitProjectOptions, InitProjectResult } from "./types.ts";

function runGitSilent(args: string[], cwd: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    child.on("error", () => resolvePromise(false));
    child.on("close", (code) => resolvePromise(code === 0));
  });
}

/** Make a new Git-backed Flamingo site project in `dir` from a template. Files already there stay, unless forced. */
export async function initProject(dir: string, options: InitProjectOptions = {}): Promise<InitProjectResult> {
  const root = resolve(dir);
  const template = options.template ?? DEFAULT_TEMPLATE;
  const files = await readTemplate(template, options.name ?? (basename(root) || "my-flamingo-app"));
  if (!options.force && (await findManifestPath(root))) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `A Flamingo manifest already exists in '${root}'. Pass --force to overwrite.`,
    );
  }

  const written: string[] = [];
  for (const { path, content } of files) {
    const target = join(root, path);
    if (path !== PROJECT_MANIFEST_FILENAME && !options.force && (await fileExists(target))) continue;
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
    written.push(path);
  }
  written.push(...(await writeEditorTypes(root, (await readProjectManifestOnly(root))?.manifest)));

  const alreadyGit = await runGitSilent(["rev-parse", "--is-inside-work-tree"], root);
  const gitInitialized = !alreadyGit && (await runGitSilent(["init", "-b", "main"], root));
  // Plain `git push` then works too. In a repository that was there, the first deploy sees to it.
  if (gitInitialized) await installPushHook({ cwd: root });

  return { projectDir: root, template, files: written, ...(gitInitialized ? { gitInitialized: true } : {}) };
}
