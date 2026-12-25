import { relative, resolve } from "node:path";
import { FlamingoError, SITE_AUTHORING_HINT, type SiteProjectManifest } from "@flamingo/protocol";
import { printJson, requireSiteId, type CliArgs, type CliCommand } from "../../cli-command.ts";
import {
  initProject,
  listTemplates,
  loadProject,
  loadSeedDocuments,
  NO_SITE_TEMPLATE,
  seedProject,
} from "../../project.ts";
import { readProjectManifestOnly } from "../../project/build.ts";

/** From a new project to a deployed site. */
function nextSteps(dir: string, manifest: SiteProjectManifest | undefined): string[] {
  const seed = manifest?.seed === undefined ? "" : " --seed";
  const bound = Object.keys(manifest?.bindings ?? {}).length > 0;
  return [
    ...(dir ? [`cd ${dir}`] : []),
    `npx @semistrict/flamingo dev${seed}  (${
      bound
        ? "look at its layout in a browser: the stored bindings it works through run only once it is deployed"
        : "look at it in a browser; its data stays on this machine"
    })`,
    "npx @semistrict/flamingo dev preview  (or get a screenshot of it)",
    "git add -A && git commit -m 'First version'",
    `npx @semistrict/flamingo deploy --create${seed}`,
  ];
}

function templateOption(options: CliArgs["options"]): string | undefined {
  const template = typeof options.template === "string" ? options.template.trim() : undefined;
  if (options["no-site"] !== true) return template;
  if (template) {
    throw new FlamingoError("INVALID_QUERY", "Pass either --template or --no-site, not both.", {
      hint: `--no-site is short for --template ${NO_SITE_TEMPLATE}.`,
    });
  }
  return NO_SITE_TEMPLATE;
}

const initCommand: CliCommand = {
  path: ["init"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Start a new Git-backed Flamingo site project, from a starter or an example (--template)",
  description:
    SITE_AUTHORING_HINT +
    "\n\nMakes a project directory with flamingo.jsonc (JSONC manifest), flamingo.rules and the site's files, and runs `git init -b main` if not already in a Git repository. Without --template it is a small live list; --template page is one page that stores nothing; --list-templates names the rest, whole apps and documents to change into your own. Run it locally with `npx @semistrict/flamingo dev` and look at it, then deploy with `npx @semistrict/flamingo deploy --create`.",
  positionals: [{ name: "dir", optional: true }],
  options: {
    name: { type: "string", valueName: "name", description: "Site name in flamingo.jsonc (default: directory name)" },
    template: { type: "string", valueName: "name", description: "What to start from (default: app; see --list-templates)" },
    "list-templates": { type: "boolean", description: "List the templates with a line on each, and make nothing" },
    "no-site": { type: "boolean", description: "Collections and rules with no page (short for --template data)" },
  },
  async run(ctx, { positionals: [dir], options }) {
    if (options["list-templates"] === true) {
      const templates = await listTemplates();
      const width = Math.max(...templates.map(({ name }) => name.length));
      for (const { name, description } of templates) ctx.io.stdout(`${name.padEnd(width)}  ${description}`);
      return;
    }
    const targetDir = dir ? resolve(ctx.cwd, dir) : ctx.cwd;
    const result = await initProject(targetDir, {
      name: typeof options.name === "string" ? options.name : undefined,
      template: templateOption(options),
      force: options.force === true,
    });
    const manifest = (await readProjectManifestOnly(targetDir))?.manifest;
    printJson(ctx.io, {
      ...result,
      ...(manifest?.site ? { siteAuthoring: { guide: SITE_AUTHORING_HINT } } : {}),
      next: nextSteps(relative(ctx.cwd, targetDir), manifest),
    });
  },
};

const seedCommand: CliCommand = {
  path: ["seed"],
  category: "Project Sync (flamingo.jsonc)",
  summary: "Insert missing records from seed.jsonc / seed.json into a live site's database",
  supportsDryRun: true,
  description:
    "Reads seed.jsonc (or seed.json, or the path configured in flamingo.jsonc) in <dir> (default '.') and inserts any records that do not already exist in the target site's database. Pass --dry-run to preview counts without writing.",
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
        ...(ctx.defaultSiteId ? { siteId: ctx.defaultSiteId } : {}),
        seedPath,
        dryRun: true,
        offline: true,
        seed: { documentCount: docs.length, total: docs.length },
      });
      return;
    }
    const siteId = await requireSiteId(ctx);
    const connection = await ctx.connect();
    const result = await seedProject(connection, siteId, targetDir, {
      ...(seedPathOverride ? { seedPath: seedPathOverride } : {}),
    });
    printJson(ctx.io, {
      ...result,
      seed: { created: result.created, skipped: result.skipped, total: result.total },
    });
  },
};

export const PROJECT_COMMANDS = [initCommand, seedCommand] as const;
