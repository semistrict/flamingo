import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import type { FlamingoCommandSpec } from "@flamingo/commands";
import { z } from "zod";
import type { CliOptionSpec } from "../../cli-command.ts";
import { allowedFieldsForAction } from "./action-metadata.ts";
import {
  INPUT_OPTION,
  OUT_OPTION,
  type InputField,
  type JsonSchema,
  type ServerCommandSpec,
  type ValueKind,
} from "./types.ts";

export function valueKind(schema: JsonSchema): ValueKind {
  const variants = schema.anyOf ?? schema.oneOf ?? [schema];
  const types = new Set(
    variants.flatMap((v) => {
      if (v.type !== undefined) return [v.type].flat();
      const literals = v.enum ?? ("const" in v ? [v.const] : []);
      return literals.map((value) => (value === null ? "null" : typeof value));
    }),
  );
  types.delete("null");
  if (types.size !== 1) return "json";
  const [type] = types;
  if (type === "string") return "string";
  if (type === "number" || type === "integer") return "number";
  if (type === "boolean") return "boolean";
  return "json";
}

/** `siteId` → `site-id`. */
export function optionName(field: string): string {
  return field.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/** `site_manage` → `["site", "manage"]`. */
export function commandPath(name: string): [string] | [string, string] {
  if (name === "records_watch") return ["poll"];
  const split = name.indexOf("_");
  return [name.slice(0, split), name.slice(split + 1).replaceAll("_", "-")];
}

export function expandedCommandPath(commandName: string, fixedAction?: string): readonly string[] {
  const basePath = commandPath(commandName);
  if (fixedAction === undefined) return basePath;
  const actionSlug = fixedAction.replaceAll("_", "-");
  if (basePath.length === 2 && (basePath[1] === "manage" || basePath[1] === "inspect")) {
    return [basePath[0], actionSlug];
  }
  return [...basePath, actionSlug];
}

/** A JSON option value: inline JSON, `@<file>`, or `-` for stdin. */
export async function readJsonArgument(value: string, option: string): Promise<unknown> {
  const source =
    value === "-" ? await text(process.stdin) : value.startsWith("@") ? await readFile(value.slice(1), "utf8") : value;
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(`--${option} must be JSON (or @<file>, or - for stdin).`);
  }
}

export function inputFields(schema: JsonSchema, bundled?: readonly InputField[]): InputField[] {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {}).map(([field, fieldSchema]) => ({
    field,
    option: optionName(field),
    kind: valueKind(fieldSchema),
    required: required.has(field),
    schema: fieldSchema,
    // A changed schema cannot turn a literal string argument into a local file read.
    fileInput: !bundled || bundled.some((f) => f.field === field && f.kind === "json"),
  }));
}

/** The input fields of a command as this CLI knows it. */
export function bundledInputFields(command: Pick<FlamingoCommandSpec, "input">): InputField[] {
  return inputFields(z.toJSONSchema(command.input, { io: "input", unrepresentable: "any" }) as JsonSchema);
}

/**
 * Leading dispatch field (`section` before `action`, since `org_inspect`/`site_inspect` also
 * carry an audit-log `action` filter) accepted as an optional positional argument on the CLI.
 */
export function findDispatchField(fields: readonly InputField[]): InputField | undefined {
  const byName = (name: string) =>
    fields.find((f) => f.field === name && Array.isArray(f.schema.enum) && f.schema.enum.length > 0);
  return byName("section") ?? byName("action");
}

export function normalizeEnumPositional(raw: string, allowed: readonly unknown[]): string {
  if (allowed.includes(raw)) return raw;
  const underscored = raw.replaceAll("-", "_");
  if (allowed.includes(underscored)) return underscored;
  return raw;
}

export function describeField({ kind, required, schema, field, fileInput }: InputField): string {
  const notes = [
    schema.description,
    schema.enum ? `one of ${schema.enum.join(", ")}` : undefined,
    kind === "json" ? (fileInput ? "JSON, @<file>, or - for stdin" : "inline JSON") : undefined,
    required ? "required" : undefined,
    schema.default !== undefined ? `default ${JSON.stringify(schema.default)}` : undefined,
    field === "siteId" ? "default --site" : undefined,
  ];
  return notes.filter(Boolean).join("; ");
}

export async function coerceFieldValue(value: string | boolean, { kind, option, fileInput }: InputField): Promise<unknown> {
  if (typeof value === "boolean") return value;
  switch (kind) {
    case "string":
      return value;
    case "number": {
      const n = Number(value);
      if (value.trim() === "" || Number.isNaN(n)) throw new Error(`--${option} must be a number.`);
      return n;
    }
    case "boolean":
      return value === "true";
    case "json":
      if (!fileInput && (value === "-" || value.startsWith("@"))) {
        throw new Error(`Use inline JSON for --${option} or pass the whole input with --input @file or --input -.`);
      }
      return readJsonArgument(value, option);
  }
}

export function hasScreenshotOutputCommand(commandName: string): boolean {
  return commandName === "site_preview";
}

export function opensBrowserCommand(commandName: string): boolean {
  return commandName === "connections_connect" || commandName === "view_open";
}

export function filterCommandFields(
  command: ServerCommandSpec,
  rawFields: readonly InputField[],
  fixedAction?: string,
  knownBundledFieldNames?: ReadonlySet<string>,
): InputField[] {
  const hasScreenshotOutput = hasScreenshotOutputCommand(command.name);
  const opensBrowser = opensBrowserCommand(command.name);
  const allowedFields = fixedAction !== undefined ? allowedFieldsForAction(command.name, fixedAction) : undefined;
  // Keep flags that drive local output/browser behavior — bound `action` discriminators — and
  // sibling-action fields out of this subcommand's options. Newly discovered server fields absent
  // from the bundled schema still pass through for forward compatibility.
  return rawFields.filter(({ field, option }) => {
    if (fixedAction !== undefined && field === "action") return false;
    if (allowedFields && !allowedFields.has(field)) {
      const isNewDiscoveredField =
        "inputSchema" in command &&
        knownBundledFieldNames !== undefined &&
        knownBundledFieldNames.size > 0 &&
        !knownBundledFieldNames.has(field);
      if (!isNewDiscoveredField) return false;
    }
    if (option === OUT_OPTION) return !hasScreenshotOutput;
    if (option === "print") return !opensBrowser;
    if (option === "tree") return command.name !== "view_snapshot";
    return true;
  });
}

export function buildCommandOptions(
  command: ServerCommandSpec,
  fields: readonly InputField[],
  fixedAction?: string,
): Record<string, CliOptionSpec> {
  const hasScreenshotOutput = hasScreenshotOutputCommand(command.name);
  const opensBrowser = opensBrowserCommand(command.name);
  const options: Record<string, CliOptionSpec> = {};
  for (const f of fields) {
    options[f.option] = {
      type: f.kind === "boolean" ? "boolean" : "string",
      description: describeField(f),
      valueName: f.kind === "json" ? "json" : f.kind,
    };
  }
  if (command.name === "connections_manage") {
    delete options.secret;
    if (fixedAction === undefined || fixedAction === "create" || fixedAction === "rotate") {
      options["secret-stdin"] = {
        type: "boolean",
        description: "Read the write-only credential from piped stdin for create or rotate. Omit for a private setup link.",
      };
    }
  }
  if (opensBrowser) {
    options.print = { type: "boolean", description: "Print the link without opening the default browser" };
  }
  if (command.name === "view_snapshot") {
    options.tree = { type: "boolean", description: "Print just the accessibility tree with element references" };
  }
  if (hasScreenshotOutput) {
    options[OUT_OPTION] = {
      type: "string",
      valueName: "path",
      description: "Write the screenshot to this PNG file; those of `screenshot` actions go next to it, as <name>-1.png and so on",
    };
  }
  options[INPUT_OPTION] = {
    type: "string",
    valueName: "json",
    description: "The whole input as JSON (@<file>, or - for stdin); options override its fields",
  };
  return options;
}
