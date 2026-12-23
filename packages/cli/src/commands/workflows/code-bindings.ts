import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { findCommand } from "@flamingo/commands";
import {
  CodeSourceSchema,
  DATABASE_BINDING_NAME,
  FlamingoError,
  MAX_CODE_SOURCE_BYTES,
  type EnvEntryDescription,
  type EnvEntryInfo,
} from "@flamingo/protocol";
import { printJson, requireDatabaseId, type CliCommand, type CliContext } from "../../cli-command.ts";

const CATEGORY = "Code & Bindings" as const;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeStrictUtf8(bytes: Uint8Array, sourceLabel: string, field: string): string {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    throw new FlamingoError("INVALID_QUERY", `${sourceLabel} must be valid UTF-8 text.`, {
      details: { field, source: sourceLabel },
      hint: "Save the file as UTF-8 encoded TypeScript or JavaScript and retry.",
    });
  }
}

async function readUtf8Stdin(field: string): Promise<string> {
  const bytes = await buffer(process.stdin);
  return decodeStrictUtf8(bytes, "stdin", field);
}

async function readUtf8File(ctx: CliContext, filePath: string, field: string): Promise<string> {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new FlamingoError("INVALID_QUERY", "Provide a file path or '-' for stdin.", {
      details: { field },
    });
  }
  const absPath = resolve(ctx.cwd, trimmed);
  let bytes: Buffer;
  try {
    bytes = await readFile(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const message =
      code === "ENOENT"
        ? `File not found: ${filePath}`
        : code === "EISDIR"
          ? `Expected a file path, but '${filePath}' is a directory.`
          : `Could not read file '${filePath}': ${err instanceof Error ? err.message : String(err)}`;
    throw new FlamingoError("INVALID_QUERY", message, {
      details: { field, file: filePath, ...(code ? { errno: code } : {}) },
      hint: "Check the file path or pass '-' to read source code from stdin.",
    });
  }
  return decodeStrictUtf8(bytes, filePath, field);
}

function validateCodeSource(source: string, field: "source" | "code", what: string): string {
  if (source.trim().length === 0) {
    throw new FlamingoError("INVALID_QUERY", `${what} must not be empty.`, {
      details: { field },
      hint:
        field === "source"
          ? "Provide a non-empty TypeScript/JavaScript module whose default export is a class."
          : "Provide a non-empty TypeScript/JavaScript module: export default async function (env) { ... }.",
    });
  }
  const parsed = CodeSourceSchema.safeParse(source);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? `${what} is invalid.`;
    throw new FlamingoError("INVALID_QUERY", reason, {
      details: {
        field,
        maxBytes: MAX_CODE_SOURCE_BYTES,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Keep ${what.toLowerCase()} at or under ${MAX_CODE_SOURCE_BYTES / 1024} KiB.`,
    });
  }
  return parsed.data;
}

function printSchemaDryRun(
  ctx: CliContext,
  command: string,
  toolName: "bindings_manage" | "code_execute",
  payload: Record<string, unknown>,
): void {
  const spec = findCommand(toolName);
  if (!spec) {
    throw new FlamingoError("INTERNAL_ERROR", `Missing command definition for '${toolName}'.`);
  }
  const previewDb = ctx.defaultDatabaseId?.trim();
  const inputForValidation = {
    databaseId: previewDb || "<databaseId>",
    ...payload,
  };
  const parsed = spec.input.safeParse(inputForValidation);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
    throw new FlamingoError("INVALID_QUERY", `Invalid input for ${toolName}: ${issues.join("; ")}`, {
      details: {
        command: toolName,
        issues: parsed.error.issues.map((issue) => ({ path: issue.path.map(String), message: issue.message })),
      },
      hint: `Fix the fields in details.issues and retry. Run 'npx @semistrict/flamingo schema ${toolName}' for exact input schema.`,
    });
  }
  const data = parsed.data as Record<string, unknown>;
  let validated: Record<string, unknown>;
  if (!previewDb) {
    const { databaseId: _placeholder, ...rest } = data;
    validated = rest;
  } else {
    validated = data;
  }
  printJson(ctx.io, {
    command,
    toolName,
    dryRun: true,
    validated: true,
    input: validated,
  });
}

function hasInlineTypes(entry: EnvEntryInfo): entry is EnvEntryDescription & { types: string } {
  return typeof (entry as EnvEntryDescription).types === "string";
}

function extractTypes(result: EnvEntryInfo[] | EnvEntryDescription | undefined): string {
  if (!result || Array.isArray(result)) return "";
  return typeof result.types === "string" ? result.types.trim() : "";
}

function sanitizeCommentText(text: string): string {
  return text.replace(/[\r\n\u2028\u2029\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function formatBindingDeclaration(
  name: string,
  description: string | undefined,
  rawTypes: string,
): { moduleBlock: string; hasDefaultExport: boolean } {
  // Inside an ambient `declare module`, nested `declare` modifiers trigger TS1038.
  const stripped = rawTypes.replace(/^(\s*)(export\s+)?declare\s+/gm, "$1$2");
  const indented = stripped
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? `  ${line}` : ""))
    .join("\n");
  const safeDesc = description ? sanitizeCommentText(description) : "";
  const header = safeDesc ? `// Binding: ${name} — ${safeDesc}` : `// Binding: ${name}`;
  const hasDefaultExport = /(?:^|;|\*\/)\s*export\s+(?:default\b|\{[^}]*\bas\s+default\b)/m.test(stripped);
  return {
    moduleBlock: `${header}\ndeclare module "flamingo:bindings/${name}" {\n${indented}\n}`,
    hasDefaultExport,
  };
}

const bindingsListCommand: CliCommand = {
  path: ["bindings", "list"],
  category: CATEGORY,
  summary: "List deployed stored bindings",
  description:
    "Shortcut for bindings_manage({ action: 'list' }). Lists every deployed stored binding's name, description, version, and source.",
  async run(ctx) {
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("bindings_manage", {
      databaseId,
      action: "list",
    });
    printJson(ctx.io, result);
  },
};

const codeRunCommand: CliCommand = {
  path: ["code", "run"],
  category: CATEGORY,
  summary: "Execute a TypeScript/JS module against a database (inline, @file, or - for stdin)",
  supportsDryRun: true,
  description:
    "Shortcut for code_execute({ code }). Pass inline TypeScript/JavaScript code (prefix '@@' to pass literal code starting with '@'), @<file> to read from disk, or '-' for stdin. Pass --dry-run to validate and preview offline.",
  positionals: [{ name: "code-or-@file" }],
  async run(ctx, { positionals: [rawArg], options }) {
    const input = rawArg ?? "";
    let rawCode: string;
    if (input === "-") {
      rawCode = await readUtf8Stdin("code");
    } else if (input.startsWith("@@")) {
      rawCode = input.slice(1);
    } else if (input.startsWith("@")) {
      const filePath = input.slice(1);
      if (!filePath.trim()) {
        throw new FlamingoError("INVALID_QUERY", "Provide a file path after '@' (e.g. '@script.ts').", {
          details: { field: "code", value: rawArg },
        });
      }
      rawCode = await readUtf8File(ctx, filePath, "code");
    } else {
      rawCode = input;
    }
    const code = validateCodeSource(rawCode, "code", "Code");
    const payload = { code };
    if (options["dry-run"] === true) {
      printSchemaDryRun(ctx, "code run", "code_execute", payload);
      return;
    }
    const databaseId = await requireDatabaseId(ctx);
    const result = await (await ctx.connect()).call("code_execute", {
      databaseId,
      code,
    });
    printJson(ctx.io, result);
  },
};

const codeTypesCommand: CliCommand = {
  path: ["code", "types"],
  category: CATEGORY,
  summary: "Inspect env entries and TypeScript declarations for code_execute & bindings",
  description:
    "Shortcut for code_describe({ databaseId, name? }). Pass --raw to print raw .d.ts declarations directly to stdout (e.g. 'flamingo code types --raw > flamingo-env.d.ts').",
  positionals: [{ name: "name", optional: true }],
  options: {
    raw: {
      type: "boolean",
      description: "Print raw TypeScript (.d.ts) declarations directly to stdout",
    },
  },
  async run(ctx, { positionals: [rawName], options }) {
    const rawMode = options.raw === true;
    let name: string | undefined;
    if (rawName !== undefined) {
      const trimmed = rawName.trim();
      if (!trimmed) {
        throw new FlamingoError("INVALID_QUERY", "Provide a non-empty env entry <name> (e.g. 'DB' or a binding name).", {
          details: { field: "name", value: rawName },
        });
      }
      name = trimmed;
    }
    const databaseId = await requireDatabaseId(ctx);
    const connection = await ctx.connect();

    if (name !== undefined) {
      const detail = await connection.call("code_describe", { databaseId, name });
      if (!rawMode) {
        printJson(ctx.io, detail);
        return;
      }
      const types = extractTypes(detail);
      if (!types) {
        throw new FlamingoError("NOT_FOUND", `No TypeScript declarations available for '${name}'.`, {
          details: { name },
          hint: "Run 'npx @semistrict/flamingo code types' without --raw to inspect available env entries.",
        });
      }
      ctx.io.stdout(types);
      return;
    }

    const overview = await connection.call("code_describe", { databaseId });
    if (!rawMode) {
      printJson(ctx.io, overview);
      return;
    }

    if (!Array.isArray(overview)) {
      ctx.io.stdout(extractTypes(overview));
      return;
    }

    const coreEntry = overview.find((entry) => entry.name === DATABASE_BINDING_NAME)
      ?? overview.find((entry) => entry.kind === "database" || entry.kind === "caller");
    const inlineCore = overview.find(
      (entry) => (entry.kind === "database" || entry.kind === "caller") && hasInlineTypes(entry),
    );
    const bindingEntries = overview.filter((entry) => entry.kind === "binding");

    const [coreDetail, ...bindingDetails] = await Promise.all([
      coreEntry && !inlineCore
        ? connection.call("code_describe", { databaseId, name: coreEntry.name })
        : Promise.resolve(inlineCore),
      ...bindingEntries.map((entry) =>
        hasInlineTypes(entry)
          ? Promise.resolve(entry)
          : connection.call("code_describe", { databaseId, name: entry.name }),
      ),
    ]);

    const sections: string[] = [];
    const coreTypes = extractTypes(coreDetail);
    if (coreTypes) sections.push(coreTypes);

    const envAugmentations: string[] = [];
    for (let i = 0; i < bindingEntries.length; i++) {
      const entry = bindingEntries[i]!;
      const bindingTypes = extractTypes(bindingDetails[i]);
      if (!bindingTypes) continue;
      const { moduleBlock, hasDefaultExport } = formatBindingDeclaration(entry.name, entry.description, bindingTypes);
      sections.push(moduleBlock);
      if (hasDefaultExport) {
        envAugmentations.push(
          `  ${entry.name}: InstanceType<typeof import("flamingo:bindings/${entry.name}").default>;`,
        );
      }
    }

    if (envAugmentations.length > 0) {
      const body = envAugmentations.join("\n");
      sections.push(`interface CodeEnv {\n${body}\n}`);
      sections.push(`interface BindingEnv {\n${body}\n}`);
    }

    ctx.io.stdout(sections.join("\n\n"));
  },
};

export const CODE_BINDINGS_COMMANDS: readonly CliCommand[] = [
  bindingsListCommand,
  codeRunCommand,
  codeTypesCommand,
] as const;
