import type { CliCommand, CliOptionSpec } from "../../cli-command.ts";
import type { DiscoveredCommand } from "../discovery.ts";
import {
  CATEGORY_BY_GROUP,
  OVERRIDDEN_COMMANDS,
  SHADOWED_ACTION_ALIASES,
  SHADOWED_ACTIONS,
  formatActionSummary,
} from "./action-metadata.ts";
import { executeServerCommand } from "./execution.ts";
import {
  buildCommandOptions,
  commandPath,
  expandedCommandPath,
  filterCommandFields,
  findDispatchField,
  inputFields,
} from "./schema-options.ts";
import { INPUT_OPTION, type InputField, type ServerCliCommand, type ServerCommandSpec } from "./types.ts";

export function buildCliCommand(
  command: ServerCommandSpec,
  rawFields: readonly InputField[],
  fixedAction?: string,
  knownBundledFieldNames?: ReadonlySet<string>,
): ServerCliCommand {
  const fields = filterCommandFields(command, rawFields, fixedAction, knownBundledFieldNames);
  const dispatchField = fixedAction !== undefined ? undefined : findDispatchField(fields);
  const options = buildCommandOptions(command, fields, fixedAction);
  const path = expandedCommandPath(command.name, fixedAction);
  const positional = command.name === "records_watch" ? "collection" : command.name === "view_eval" ? "expression" : undefined;

  return {
    toolName: command.name,
    ...(fixedAction !== undefined ? { fixedAction } : {}),
    dispatchValues: (dispatchField?.schema.enum ?? [])
      .filter((value): value is string => typeof value === "string" && /^[a-z][a-z0-9_-]*$/.test(value))
      .map((value) => value.replaceAll("_", "-")),
    path,
    category: CATEGORY_BY_GROUP[path[0]!] ?? "Orgs, Databases & Sessions",
    summary: fixedAction !== undefined ? formatActionSummary(command, fixedAction) : command.title,
    supportsDryRun: true,
    description: [
      command.description,
      ...(command.name === "records_mutate"
        ? [`Example: --operations '[{"op":"create","collection":"tasks","data":{"title":"..."}}]'`]
        : []),
      fixedAction !== undefined
        ? `MCP tool: ${command.name} (action: ${fixedAction})`
        : `MCP tool: ${command.name}`,
    ].join("\n\n"),
    ...(positional ? { positionals: [{ name: positional, optional: true }] } : {}),
    ...(dispatchField ? { positionals: [{ name: dispatchField.field, optional: true }] } : {}),
    options,
    run(ctx, args) {
      return executeServerCommand({ command, fields, path, fixedAction, positional, dispatchField }, ctx, args);
    },
  };
}

export function toCliCommands(
  command: ServerCommandSpec,
  fields: readonly InputField[],
  knownBundledFieldNames?: ReadonlySet<string>,
): ServerCliCommand[] {
  const dispatchField = findDispatchField(fields);
  if (dispatchField?.field === "action") {
    const actions = (dispatchField.schema.enum ?? []).filter(
      (value): value is string =>
        typeof value === "string" &&
        /^[a-z][a-z0-9_-]*$/.test(value) &&
        !SHADOWED_ACTIONS.has(`${command.name}:${value}`),
    );
    if (actions.length > 0) {
      return actions.map((action) => buildCliCommand(command, fields, action, knownBundledFieldNames));
    }
    if ((dispatchField.schema.enum ?? []).length > 0) {
      return [];
    }
  }
  return [buildCliCommand(command, fields, undefined, knownBundledFieldNames)];
}

/**
 * Check whether a candidate CLI path is already owned or shadowed by a native workflow command.
 * Both `mergeCliCommands` and `discoveredSubcommands` share this exact rule so runtime dispatch
 * (`findCliCommand` checking `WORKFLOW_COMMANDS` first) and help/discovery stay strictly consistent.
 */
export function isReservedByWorkflow(path: readonly string[], workflows: readonly CliCommand[]): boolean {
  return workflows.some(
    (workflow) =>
      workflow.path.length <= path.length &&
      workflow.path.every((word, index) => word === path[index]),
  );
}

/**
 * Combine native workflow commands and server-derived commands, letting richer workflow
 * implementations win whenever a server command collides with a workflow path.
 */
export function mergeCliCommands<TWorkflow extends CliCommand, TServer extends CliCommand>(
  workflows: readonly TWorkflow[],
  serverCommands: readonly TServer[],
): Array<TWorkflow | TServer> {
  return [...workflows, ...serverCommands.filter((c) => !isReservedByWorkflow(c.path, workflows))];
}

/** Resolve the user-facing CLI command path for an MCP tool call (used in validation hints). */
export function resolveCliHelpCommand(
  serverCommands: readonly ServerCliCommand[],
  toolName: string,
  input?: Record<string, unknown>,
): string {
  const action = typeof input?.action === "string" ? input.action : undefined;
  if (action !== undefined) {
    const shadowed = SHADOWED_ACTION_ALIASES[`${toolName}:${action}`];
    if (shadowed) return shadowed;
    const exact = serverCommands.find((c) => c.toolName === toolName && c.fixedAction === action);
    if (exact) return exact.path.join(" ");
  }
  const match = serverCommands.find((c) => c.toolName === toolName && c.fixedAction === undefined);
  if (match) return match.path.join(" ");
  if (toolName === "logs_read") return "logs";
  if (toolName === "docs_get") return "docs";
  if (toolName === "records_get") return "records get";
  if (toolName === "inbox_read") return input?.mode === "watch" ? "inbox watch" : "inbox list";
  if (toolName === "assets_write") return action === "edit" ? "assets edit" : "assets put";
  if (
    serverCommands.some((c) => c.toolName === toolName && c.fixedAction !== undefined) ||
    Object.keys(SHADOWED_ACTION_ALIASES).some((key) => key.startsWith(`${toolName}:`))
  ) {
    return `schema ${toolName}`;
  }
  const base = commandPath(toolName);
  if (base.length === 2 && (base[1] === "manage" || base[1] === "inspect")) {
    return `schema ${toolName}`;
  }
  return base.join(" ");
}

/** Reserve native workflows, global flags and local I/O switches for the installed CLI. */
export function buildDiscoveredSubcommands(
  catalog: DiscoveredCommand[],
  workflows: readonly CliCommand[],
  globalOptions: Readonly<Record<string, CliOptionSpec>>,
  bundledFields: ReadonlyMap<string, readonly InputField[]>,
  bundledFieldNames: ReadonlyMap<string, ReadonlySet<string>>,
): ServerCliCommand[] {
  const reserved = new Set([...Object.keys(globalOptions), INPUT_OPTION, "secret-stdin"]);
  const commands = new Map<string, ServerCliCommand>();
  for (const command of catalog) {
    if (OVERRIDDEN_COMMANDS.has(command.name)) continue;
    const basePath = commandPath(command.name);
    if (basePath[0] === "help" || basePath[0] in Object.prototype) continue;
    const fields = inputFields(command.inputSchema, bundledFields.get(command.name) ?? []);
    if (fields.some(({ field, option }) => field in Object.prototype || reserved.has(option))) continue;
    for (const expanded of toCliCommands(command, fields, bundledFieldNames.get(command.name))) {
      if (expanded.path.some((seg) => seg in Object.prototype)) continue;
      if (isReservedByWorkflow(expanded.path, workflows)) continue;
      const pathKey = expanded.path.join(" ");
      if (commands.has(pathKey)) continue;
      commands.set(pathKey, expanded);
    }
  }
  return [...commands.values()];
}
