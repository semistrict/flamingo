import type { FlamingoCommandSpec } from "@flamingo/commands";
import type { CliCommand } from "../../cli-command.ts";
import type { DiscoveredCommand } from "../discovery.ts";

export type ServerCliCommand = CliCommand & {
  toolName: string;
  dispatchValues: string[];
  fixedAction?: string;
};

export interface JsonSchema {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  description?: string;
  default?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: string[];
}

/** How an option's text becomes an input value. */
export type ValueKind = "string" | "number" | "boolean" | "json";

export interface InputField {
  field: string;
  option: string;
  kind: ValueKind;
  required: boolean;
  schema: JsonSchema;
  fileInput: boolean;
}

export type ServerCommandSpec = FlamingoCommandSpec | DiscoveredCommand;

/** The whole input, as JSON; its own options override its fields. */
export const INPUT_OPTION = "input";

/** Where `flamingo pages preview` writes the PNG screenshot, instead of dropping the binary bytes. */
export const OUT_OPTION = "out";
