import { resolve, win32 } from "node:path";
import { FlamingoError, SITE_AUTHORING_HINT } from "@flamingo/protocol";
import { printJson, requireDatabaseId, type CliCommand } from "../../cli-command.ts";
import { initProject, loadProject, loadSeedDocuments, seedProject } from "../../project.ts";

/** Derive a fallback database name from a POSIX or Windows project directory path. */
export function deriveProjectDatabaseName(targetDir: string): string {
  const trimmed = targetDir.replace(/[\\/]+$/, "");
  const name = win32.basename(trimmed);
  if (!name || /^[a-zA-Z]:$/.test(name)) return "flamingo-app";
  return name;
}

const initCommand: CliCommand = {
  path: ["init"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Scaffold a new Git-backed Flamingo project directory (flamingo.jsonc + rules + pages/)",
  description:
    SITE_AUTHORING_HINT +
    "\n\nCreates a Git-backed Flamingo project directory with flamingo.jsonc (JSONC manifest), flamingo.rules, and starter pages/, and runs `git init -b main` if not already in a Git repository. Run locally with `npx @semistrict/flamingo dev` and deploy with `npx @semistrict/flamingo deploy --create`.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    name: { type: "string", valueName: "name", description: "Database name in flamingo.jsonc (default: directory name)" },
    "no-pages": { type: "boolean", description: "Skip scaffolding the starter pages/ directory" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const result = await initProject(targetDir, {
      name: typeof options.name === "string" ? options.name : undefined,
      withPages: options["no-pages"] !== true,
      force: options.force === true,
    });
    printJson(ctx.io, options["no-pages"] ? result : { ...result, pageAuthoring: { guide: SITE_AUTHORING_HINT } });
  },
};

const seedCommand: CliCommand = {
  path: ["seed"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Insert missing records from seed.jsonc / seed.json into a live database",
  supportsDryRun: true,
  description:
    "Reads seed.jsonc (or seed.json, or the path configured in flamingo.jsonc) in <dir> (default '.') and inserts any records that do not already exist in the target database. Pass --dry-run to preview counts without writing.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    file: { type: "string", valueName: "path", description: "Override seed JSON/JSONC file path" },
  },
  async run(ctx, { positionals: [dir], options }) {
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const seedPathOverride =
      typeof options.file === "string" && options.file.trim()
        ? resolve(ctx.cwd, options.file.trim())
        : undefined;
    if (options["dry-run"] === true) {
      const project = await loadProject(targetDir);
      const seedPath = seedPathOverride ?? project.seedPath;
      if (!seedPath) {
        throw new FlamingoError(
          "NOT_FOUND",
          `No seed file (seed.jsonc / seed.json) was found in '${project.dir}'.`,
          { hint: "Create seed.jsonc (or set \"seed\" in flamingo.jsonc) before running `flamingo seed`." },
        );
      }
      const docs = await loadSeedDocuments(seedPath);
      printJson(ctx.io, {
        projectDir: project.dir,
        ...(ctx.defaultDatabaseId ? { databaseId: ctx.defaultDatabaseId } : {}),
        seedPath,
        dryRun: true,
        offline: true,
        seed: { documentCount: docs.length, total: docs.length },
      });
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const connection = await ctx.connect();
    const result = await seedProject(connection, databaseId, targetDir, {
      ...(seedPathOverride ? { seedPath: seedPathOverride } : {}),
    });
    printJson(ctx.io, {
      ...result,
      seed: { created: result.created, skipped: result.skipped, total: result.total },
    });
  },
};

export const PROJECT_COMMANDS = [initCommand, seedCommand] as const;
