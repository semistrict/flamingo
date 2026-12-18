import { resolve } from "node:path";
import { type ResolvedOrgTheme } from "@flamingo/protocol";
import { printJson, type CliCommand } from "../../cli-command.ts";
import { loadOrgThemeDir, writeOrgThemeDir } from "../../theme.ts";

const orgThemePushCommand: CliCommand = {
  path: ["org", "theme", "push"],
  category: "Orgs, Databases & Sessions",
  summary: "Validate and push an organization theme directory (theme.jsonc, theme.css, guidelines.md)",
  description: [
    "Reads an organization theme from <dir> (default '.') containing theme.jsonc or theme.json,",
    "optional theme.css (mapped to customCss), and optional guidelines.md (mapped to guidelines),",
    "and applies it with org_manage({ action: 'set_theme' }).",
    "Theme configs may reference design-system token stylesheets via stylesheets: [\"/npm/<pkg>@<ver>/<file>.css\"].",
    "Pass --dry-run to validate offline without writing, or --reset to restore Flamingo's default theme.",
  ].join("\n\n"),
  positionals: [{ name: "dir", optional: true }],
  options: {
    "dry-run": { type: "boolean", description: "Validate the theme directory offline without applying it" },
    reset: { type: "boolean", description: "Reset the organization theme back to Flamingo defaults" },
  },
  async run(ctx, { positionals: [dir], options }) {
    if (options.reset === true) {
      if (options["dry-run"] === true) {
        printJson(ctx.io, { dryRun: true, theme: null });
        return;
      }
      const res = await (await ctx.connect()).call("org_manage", { action: "set_theme", theme: null });
      printJson(ctx.io, res);
      return;
    }
    const cwd = ctx.io.cwd ?? process.cwd();
    const target = dir ? resolve(cwd, dir) : cwd;
    const loaded = await loadOrgThemeDir(target);
    if (options["dry-run"] === true) {
      printJson(ctx.io, { dryRun: true, files: loaded.files, theme: loaded.theme });
      return;
    }
    const res = await (await ctx.connect()).call("org_manage", { action: "set_theme", theme: loaded.theme });
    printJson(ctx.io, res);
  },
};

const orgThemePullCommand: CliCommand = {
  path: ["org", "theme", "pull"],
  category: "Orgs, Databases & Sessions",
  summary: "Write the organization's active theme to a local directory (theme.json, theme.css, guidelines.md)",
  positionals: [{ name: "dir", optional: true }],
  async run(ctx, { positionals: [dir] }) {
    const cwd = ctx.io.cwd ?? process.cwd();
    const target = dir ? resolve(cwd, dir) : cwd;
    const resolved = (await (await ctx.connect()).call("org_inspect", { section: "theme" })) as ResolvedOrgTheme;
    const written = await writeOrgThemeDir(target, resolved);
    printJson(ctx.io, written);
  },
};

export const THEME_COMMANDS = [orgThemePushCommand, orgThemePullCommand] as const;
