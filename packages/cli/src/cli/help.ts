import { SITE_AUTHORING_HINT } from "@flamingo/protocol";
import pkg from "../../package.json" with { type: "json" };
import type { CliCommand, CliCommandCategory, CliOptionSpec } from "../cli-command.ts";
import { GLOBAL_OPTIONS } from "./options.ts";

const CATEGORY_ORDER: readonly CliCommandCategory[] = [
  "Setup & Context",
  "Project Sync (flamingo.jsonc)",
  "Local Emulator & Dev",
  "Docs & Agent Skills (Offline)",
  "Hosted Sites (flamingo:pages)",
  "Preview Browser",
  "Realtime Watch",
  "Logs & Errors",
  "Records",
  "Assets",
  "Security Rules & Indexes",
  "Outside APIs & Secrets",
  "Code & Bindings",
  "Orgs, Databases & Sessions",
];

function commandUsage(command: CliCommand): string {
  const positionals = (command.positionals ?? []).map((p) => {
    const label = p.variadic ? `${p.name}...` : p.name;
    return p.optional ? `[${label}]` : `<${label}>`;
  });
  return [...command.path, ...positionals].join(" ");
}

function optionFlag(name: string, spec: CliOptionSpec): string {
  const long = spec.type === "boolean" ? `--${name}` : `--${name} <${spec.valueName ?? "value"}>`;
  return spec.short ? `-${spec.short}, ${long}` : long;
}

function optionRows(options: Readonly<Record<string, CliOptionSpec>>): string[] {
  const visible = Object.entries(options).filter(([, spec]) => !spec.hidden);
  if (visible.length === 0) return [];
  const rows = visible.map(([name, spec]) => [optionFlag(name, spec), spec.description]);
  const width = Math.max(...rows.map(([flag]) => flag!.length));
  return rows.map(([flag, description]) => `  ${flag!.padEnd(width)}  ${description}`.trimEnd());
}

export const usage = (command: CliCommand) => `npx @semistrict/flamingo ${commandUsage(command)}`;

/** One row per command, aligned with every other command's row. */
function commandRows(
  commands: readonly CliCommand[],
  width = Math.max(...commands.map((c) => commandUsage(c).length)),
): string[] {
  return commands.map((c) => `  ${commandUsage(c).padEnd(width)}  ${c.summary}`);
}

export function overviewHelp(commands: readonly CliCommand[]): string {
  const width = Math.max(...commands.map((c) => commandUsage(c).length));
  const sections: string[] = [
    `Flamingo CLI ${pkg.version}`,
    "",
    "Usage: npx @semistrict/flamingo <command> [options]",
    "",
    "Flamingo CLI: local file & site workflows, realtime LiveQuery watch,",
    "offline embedded docs & agent skills, and every Flamingo MCP tool.",
  ];

  const grouped = new Map<CliCommandCategory, CliCommand[]>();
  for (const cmd of commands) {
    const cat = cmd.category ?? "Orgs, Databases & Sessions";
    const list = grouped.get(cat) ?? [];
    list.push(cmd);
    grouped.set(cat, list);
  }

  for (const category of CATEGORY_ORDER) {
    const cmds = grouped.get(category);
    if (!cmds || cmds.length === 0) continue;
    sections.push("", `${category}:`);
    if (category === "Hosted Sites (flamingo:pages)") sections.push("  " + SITE_AUTHORING_HINT);
    sections.push(...commandRows(cmds, width));
  }

  sections.push(
    "",
    "Global options:",
    ...optionRows(GLOBAL_OPTIONS),
    "",
    "Agent & quickstart tips (offline docs included):",
    "  npx @semistrict/flamingo skill                                        Print full agent SKILL.md (offline)",
    "  npx @semistrict/flamingo docs                                         List all embedded guides (offline)",
    "  npx @semistrict/flamingo docs search <query>                          Search every guide (offline)",
    "  npx @semistrict/flamingo watch <col> --timeout 30s --once --collect   Long-poll for data or live changes",
    "  npx @semistrict/flamingo pages push <dir> --spa --prune               Publish a local site to flamingo:pages",
    "",
    "Run 'npx @semistrict/flamingo <command> --help' for a command's options.",
  );
  return sections.join("\n");
}

export function groupHelp(group: string, commands: readonly CliCommand[]): string {
  return [
    `Commands in 'npx @semistrict/flamingo ${group}':`,
    ...(group === "pages" ? [SITE_AUTHORING_HINT, ""] : []),
    ...commandRows(commands),
    "",
    "Run 'npx @semistrict/flamingo <command> --help' for a command's options.",
  ].join("\n");
}

export function commandHelp(command: CliCommand, commands: readonly CliCommand[]): string {
  const subcommands = commands.filter(
    (c) => c.path.length > command.path.length && command.path.every((w, i) => c.path[i] === w),
  );
  return [
    `${usage(command)}${command.options ? " [options]" : ""}`,
    "",
    command.summary,
    ...(command.description ? ["", command.description] : []),
    ...(subcommands.length > 0 ? ["", "Subcommands:", ...commandRows(subcommands)] : []),
    ...(command.options ? ["", "Options:", ...optionRows(command.options)] : []),
    "",
    "Global options:",
    ...optionRows(GLOBAL_OPTIONS),
    "",
    `Run 'npx @semistrict/flamingo schema ${command.path.join(" ")}' for exact input schema.`,
  ].join("\n");
}
