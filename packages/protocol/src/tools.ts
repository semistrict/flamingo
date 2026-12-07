import { z } from "zod";
import { FlamingoError } from "./errors.ts";
import type { LogLevel } from "./logs.ts";

/**
 * Database tools (`flamingo:tools`): server-side functions a database's owners and developers
 * write, which agents (MCP), hosted pages and clients call by name. Each document of the
 * collection is one tool, named by its document ID:
 *
 * ```json
 * {
 *   "description": "Charge a customer and record the payment.",
 *   "kind": "mutation",
 *   "input": { "type": "object", "properties": { "customerId": { "type": "string" } }, "required": ["customerId"] },
 *   "source": "export default async (input, ctx) => { ... }"
 * }
 * ```
 *
 * A tool always acts as whoever calls it (its reads and writes are checked by Security Rules,
 * which see the tool as `request.auth.token.flamingo.tool`). Its `kind` says what it may do:
 *
 * - `query`: read only.
 * - `mutation`: read and write, no network. Its writes apply together, once it returns, and only
 *   if nothing it read changed meanwhile; otherwise it runs again (it has no other side effects).
 * - `action`: reads, writes (each applied at once) and outside APIs (`flamingo:apis`); never re-run.
 */

export const TOOL_KINDS = ["query", "mutation", "action"] as const;
export const ToolKindSchema = z.enum(TOOL_KINDS);
export type ToolKind = z.infer<typeof ToolKindSchema>;

/** `public` tools are called by anyone `allow invoke` admits; `internal` ones only by other tools. */
export const TOOL_VISIBILITIES = ["public", "internal"] as const;
export const ToolVisibilitySchema = z.enum(TOOL_VISIBILITIES);
export type ToolVisibility = z.infer<typeof ToolVisibilitySchema>;

/** A tool's name: its document ID in `flamingo:tools` (also usable as an MCP tool name). */
export const TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const ToolNameSchema = z
  .string()
  .regex(TOOL_NAME_RE, "Tool names start with a letter and use at most 64 letters, digits, '_' or '-'.");

/** Largest tool source (one ES module). */
export const MAX_TOOL_SOURCE_BYTES = 256 * 1024;
/** How deep tools may call tools (a top-level call is depth 1). */
export const MAX_TOOL_CALL_DEPTH = 8;
/** Console lines one tool run keeps (the rest are counted, not kept). */
export const MAX_TOOL_LOG_LINES = 50;

const utf8 = new TextEncoder();

/** A JSON Schema describing an object (what a tool takes, and optionally what it returns). */
export const ToolJsonSchemaSchema = z
  .record(z.string(), z.unknown())
  .refine((schema) => schema.type === "object", { message: 'Must be a JSON Schema with "type": "object".' });

export const ToolDefinitionSchema = z
  .object({
    description: z.string().trim().min(1).max(2_000),
    kind: ToolKindSchema,
    /** JSON Schema of the input object (default: any object). Checked before the tool runs. */
    input: ToolJsonSchemaSchema.default({ type: "object" }),
    /** JSON Schema of the result, checked after the tool returns (optional). */
    output: ToolJsonSchemaSchema.optional(),
    visibility: ToolVisibilitySchema.default("public"),
    /** One ES module whose default export is `async (input, ctx) => result`. */
    source: z
      .string()
      .min(1)
      .refine((source) => utf8.encode(source).byteLength <= MAX_TOOL_SOURCE_BYTES, {
        message: `Tool source is limited to ${MAX_TOOL_SOURCE_BYTES / 1024} KiB.`,
      }),
  })
  .strict();
export type ToolDefinition = z.output<typeof ToolDefinitionSchema>;
export type ToolDefinitionInput = z.input<typeof ToolDefinitionSchema>;

/** A `flamingo:tools` document's data as a tool definition (`INVALID_QUERY` if it is not one). */
export function parseToolDefinition(name: string, data: unknown): ToolDefinition {
  if (!TOOL_NAME_RE.test(name)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid tool name '${name}'.`, {
      hint: "Tool names start with a letter and use at most 64 letters, digits, '_' or '-'.",
    });
  }
  const parsed = ToolDefinitionSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid flamingo:tools document '${name}': ${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "malformed"}.`,
      { details: { tool: name, issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } },
    );
  }
  compileToolSchema(name, "input", parsed.data.input);
  if (parsed.data.output) compileToolSchema(name, "output", parsed.data.output);
  return parsed.data;
}

/** A validator for one of a tool's JSON Schemas (`INVALID_QUERY` if it cannot be used). */
export function compileToolSchema(name: string, which: "input" | "output", schema: Record<string, unknown>): z.ZodType {
  try {
    return z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `The ${which} schema of tool '${name}' is not a usable JSON Schema: ${err instanceof Error ? err.message : String(err)}.`,
      { details: { tool: name, schema: which } },
    );
  }
}

/** Compiled tool schemas, by schema (bounded: compiling is not free, and tools are called often). */
const compiledSchemas = new Map<string, z.ZodType>();
const MAX_COMPILED_SCHEMAS = 256;

function compiledToolSchema(name: string, which: "input" | "output", schema: Record<string, unknown>): z.ZodType {
  const key = JSON.stringify(schema);
  let compiled = compiledSchemas.get(key);
  if (!compiled) {
    compiled = compileToolSchema(name, which, schema);
    if (compiledSchemas.size >= MAX_COMPILED_SCHEMAS) compiledSchemas.delete(compiledSchemas.keys().next().value!);
    compiledSchemas.set(key, compiled);
  }
  return compiled;
}

/** `value`, checked against one of a tool's JSON Schemas (`INVALID_QUERY` with the issues otherwise). */
export function checkToolValue(
  name: string,
  which: "input" | "output",
  schema: Record<string, unknown>,
  value: unknown,
): unknown {
  const checked = compiledToolSchema(name, which, schema).safeParse(value);
  if (checked.success) return checked.data;
  const issues = checked.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
  const first = issues[0];
  throw new FlamingoError(
    "INVALID_QUERY",
    which === "input"
      ? `Invalid input for tool '${name}'${first ? `: ${first.path || "(root)"}: ${first.message}` : ""}.`
      : `Tool '${name}' returned a result its output schema rejects${first ? `: ${first.path || "(root)"}: ${first.message}` : ""}.`,
    {
      details: { tool: name, issues },
      hint:
        which === "input"
          ? "Match the tool's input schema (tools_manage({ action: 'list' }) shows it) and retry."
          : "The tool's source and its output schema disagree: fix one of them (tools_manage({ action: 'install' })).",
    },
  );
}

/** A tool as callers see it (its source is only in its `flamingo:tools` document). */
export interface ToolInfo {
  name: string;
  description: string;
  kind: ToolKind;
  visibility: ToolVisibility;
  input: Record<string, unknown>;
  output?: Record<string, unknown>;
}

export function toolInfo(name: string, definition: ToolDefinition): ToolInfo {
  return {
    name,
    description: definition.description,
    kind: definition.kind,
    visibility: definition.visibility,
    input: definition.input,
    ...(definition.output ? { output: definition.output } : {}),
  };
}

/** One console call a tool made. */
export interface ToolLogLine {
  level: LogLevel;
  message: string;
}

/** What a tool call returns: the tool's result, and (for database owners and developers) its console output. */
export interface ToolCallResult {
  result: unknown;
  logs?: ToolLogLine[];
}
