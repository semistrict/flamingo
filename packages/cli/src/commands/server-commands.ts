import { z } from "zod";
import { FLAMINGO_COMMANDS } from "@flamingo/commands";
import type { CliCommand, CliOptionSpec } from "../cli-command.ts";
import type { DiscoveredCommand } from "./discovery.ts";
import {
  buildDiscoveredSubcommands,
  mergeCliCommands,
  resolveCliHelpCommand,
  toCliCommands,
} from "./server/action-expansion.ts";
import {
  ACTION_ALLOWED_FIELDS,
  ACTION_SUMMARIES,
  OVERRIDDEN_COMMANDS,
  SHADOWED_ACTION_ALIASES,
  SHADOWED_ACTIONS,
  allowedFieldsForAction,
} from "./server/action-metadata.ts";
import { isDestructiveInvocation, redactSensitiveFields } from "./server/safety.ts";
import { commandPath, inputFields, optionName } from "./server/schema-options.ts";
import { INPUT_OPTION, type InputField, type JsonSchema, type ServerCliCommand } from "./server/types.ts";

/**
 * CLI subcommands derived from Flamingo MCP commands:
 * - Single-operation tools like `records_query` become `flamingo records query`.
 * - Section-dispatched tools (`org_inspect`, `database_inspect`, `connections_inspect`) keep an
 *   optional `[section]` positional while preserving their `--action` audit-log filter.
 * - Action-dispatched tools (`*_manage`, `rules_inspect`, `browser_tabs`, `view_edit`, and any
 *   discovered server tool with an `action` enum) expand directly into one flat CLI subcommand
 *   per action value, with zero `manage` subcommand and zero `--action` dispatch flag.
 *
 * Commands replaced by richer offline/native implementations in `workflows.ts` are excluded via
 * `OVERRIDDEN_COMMANDS` and `mergeCliCommands` so every CLI path stays unique.
 */

export {
  ACTION_ALLOWED_FIELDS,
  ACTION_SUMMARIES,
  INPUT_OPTION,
  OVERRIDDEN_COMMANDS,
  SHADOWED_ACTION_ALIASES,
  SHADOWED_ACTIONS,
  allowedFieldsForAction,
  commandPath,
  isDestructiveInvocation,
  mergeCliCommands,
  optionName,
  redactSensitiveFields,
  type ServerCliCommand,
};

const bundled = FLAMINGO_COMMANDS.filter((command) => !OVERRIDDEN_COMMANDS.has(command.name));
const bundledFields = new Map<string, InputField[]>(
  bundled.map((command) => [
    command.name,
    inputFields(z.toJSONSchema(command.input, { io: "input", unrepresentable: "any" }) as JsonSchema),
  ]),
);
const bundledFieldNames = new Map<string, ReadonlySet<string>>(
  [...bundledFields.entries()].map(([name, list]) => [name, new Set(list.map((f) => f.field))]),
);

export const SERVER_COMMANDS: readonly ServerCliCommand[] = bundled.flatMap((command) =>
  toCliCommands(command, bundledFields.get(command.name)!, bundledFieldNames.get(command.name)),
);

/** Resolve the user-facing CLI command path for an MCP tool call (used in validation hints). */
export function cliHelpCommandFor(toolName: string, input?: Record<string, unknown>): string {
  return resolveCliHelpCommand(SERVER_COMMANDS, toolName, input);
}

/** Reserve native workflows, global flags and local I/O switches for the installed CLI. */
export function discoveredSubcommands(
  catalog: DiscoveredCommand[],
  workflows: readonly CliCommand[],
  globalOptions: Readonly<Record<string, CliOptionSpec>>,
): ServerCliCommand[] {
  return buildDiscoveredSubcommands(catalog, workflows, globalOptions, bundledFields, bundledFieldNames);
}
