import { writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { printJson, type CliCommand } from "../../cli-command.ts";
import { requireEjectable } from "../../eject/checks.ts";
import { planEject } from "../../eject/plan.ts";
import { removeEditorTypes } from "../../project/editor-types.ts";
import { existingProjectDir } from "../../project/local-emulator.ts";

function nextSteps(dir: string): string[] {
  return [
    ...(dir ? [`cd ${dir}`] : []),
    "pnpm install",
    "npx @semistrict/flamingo dev  (starts Vite too: look at the site in a browser)",
    "git add -A && git commit -m 'Eject from built-in React'",
    "npx @semistrict/flamingo deploy  (builds the site and puts it live)",
  ];
}

const ejectCommand: CliCommand = {
  path: ["eject"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Give a site in built-in React its own npm packages and Vite build (one way)",
  supportsDryRun: true,
  description: [
    "For a site written in built-in React (pages/index.tsx or app.jsx) that needs an npm package, or a build of its own. Your code stays as it is, and 'flamingo dev' and 'flamingo deploy' stay the commands.",
    "Writes out the project that Flamingo otherwise builds the site in, out of sight: package.json with the usual scripts (pnpm dev, pnpm build), vite.config.js, tsconfig.json, tailwind.css, the page and the modules that start the app. It also sets site.build, site.dir and dev in flamingo.jsonc, and adds node_modules/ and the build's output to .gitignore. It installs and commits nothing: 'next' in its output says what to run.",
    "There is no command to go back, so it wants everything committed first. From then on the project has its own React and flamingo/react, and gets newer ones with pnpm (or another package manager) instead of with each Flamingo release.",
  ].join("\n\n"),
  positionals: [{ name: "dir", optional: true }],
  async run(ctx, { positionals: [dir], options }) {
    const projectDir = await existingProjectDir(ctx.cwd, dir);
    const files = await planEject(await requireEjectable(projectDir, ctx.io.env));
    const isDryRun = options["dry-run"] === true;
    if (!isDryRun) {
      for (const { path, content, change } of files) {
        await writeFile(join(projectDir, path), content, { flag: change === "create" ? "wx" : "w" });
      }
      await removeEditorTypes(projectDir);
    }
    printJson(ctx.io, {
      ...(isDryRun ? { dryRun: true } : { ejected: true }),
      projectDir,
      files: files.map(({ path, change }) => ({ path, change })),
      next: nextSteps(relative(ctx.cwd, projectDir)),
    });
  },
};

export const EJECT_COMMANDS: readonly CliCommand[] = [ejectCommand];
