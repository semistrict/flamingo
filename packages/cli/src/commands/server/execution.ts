import { readFile, writeFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import type { CommandInput, CommandOutput, FlamingoCommandName } from "@flamingo/commands";
import { FlamingoError } from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { printJson, type CliArgs, type CliContext } from "../../cli-command.ts";
import { SHADOWED_ACTION_ALIASES } from "./action-metadata.ts";
import { isDestructiveInvocation, redactSensitiveFields, validateDryRunInput } from "./safety.ts";
import {
  coerceFieldValue,
  hasScreenshotOutputCommand,
  normalizeEnumPositional,
  readJsonArgument,
} from "./schema-options.ts";
import { INPUT_OPTION, OUT_OPTION, type InputField, type ServerCommandSpec } from "./types.ts";

/** Commands whose output decides the exit code, so scripts and CI can act on it. */
const EXIT_CODES: { [TName in FlamingoCommandName]?: (output: CommandOutput<TName>, input: Record<string, unknown>) => number } = {
  rules_inspect: (report, input) =>
    input.action === "audit" &&
    report !== null &&
    typeof report === "object" &&
    (report as { state?: unknown }).state === "fail"
      ? 1
      : 0,
};

export interface ServerExecutionSpec {
  command: ServerCommandSpec;
  fields: readonly InputField[];
  path: readonly string[];
  fixedAction?: string;
  positional?: string;
  dispatchField?: InputField;
}

async function buildExecutionInput(
  spec: ServerExecutionSpec,
  ctx: CliContext,
  args: CliArgs,
): Promise<Record<string, unknown>> {
  const { command, fields, path, fixedAction, positional, dispatchField } = spec;
  const hasHtmlFileArg =
    command.name === "pages_preview" || command.name === "browser_navigate" || command.name === "browser_tabs";
  const raw = args.options[INPUT_OPTION];
  const input: Record<string, unknown> = Object.create(null);

  if (
    command.name === "connections_manage" &&
    args.options["secret-stdin"] &&
    (raw === "-" || args.options.registration === "-")
  ) {
    throw new Error("Choose a single input for stdin. Pass the registration as JSON or @file.");
  }
  if (typeof raw === "string") {
    const base = await readJsonArgument(raw, INPUT_OPTION);
    if (base === null || typeof base !== "object" || Array.isArray(base)) {
      throw new Error(`--${INPUT_OPTION} must be a JSON object.`);
    }
    if (command.name === "connections_manage" && "secret" in base && raw !== "-" && !raw.startsWith("@")) {
      throw new Error("Use --secret-stdin, --input @file or a private setup link for credentials.");
    }
    Object.assign(input, base);
  }
  if (fixedAction !== undefined) {
    if (input.action !== undefined) {
      const normalized = typeof input.action === "string" ? input.action.replaceAll("-", "_") : input.action;
      if (normalized !== fixedAction) {
        const shadowedTarget =
          typeof normalized === "string" ? SHADOWED_ACTION_ALIASES[`${command.name}:${normalized}`] : undefined;
        const suggestedAction = typeof input.action === "string" ? input.action.replaceAll("_", "-") : undefined;
        const suggestedPath =
          shadowedTarget ?? (suggestedAction ? [...path.slice(0, -1), suggestedAction].join(" ") : undefined);
        throw new FlamingoError(
          "INVALID_QUERY",
          `'${path.join(" ")}' always executes action '${fixedAction}' and cannot be overridden with action '${String(input.action)}' in --input.`,
          {
            details: { command: path.join(" "), expectedAction: fixedAction, receivedAction: input.action },
            hint: suggestedPath
              ? `Omit "action" from --input, or run 'npx @semistrict/flamingo ${suggestedPath}' instead.`
              : `Omit "action" from --input; '${path.join(" ")}' binds action '${fixedAction}' automatically.`,
          },
        );
      }
    }
    input.action = fixedAction;
  }
  if (positional && args.positionals[0] !== undefined) {
    input[positional] = args.positionals[0];
  }
  if (dispatchField && args.positionals[0] !== undefined) {
    input[dispatchField.field] = normalizeEnumPositional(
      args.positionals[0],
      dispatchField.schema.enum ?? [],
    );
  }
  for (const f of fields) {
    const value = args.options[f.option] ?? args.options[f.field];
    if (value !== undefined) {
      if (hasHtmlFileArg && f.field === "html" && typeof value === "string") {
        input[f.field] =
          value === "-"
            ? await text(process.stdin)
            : value.startsWith("@")
              ? await readFile(value.slice(1), "utf8")
              : value;
      } else {
        const coerced = await coerceFieldValue(value, f);
        input[f.field] =
          dispatchField && f.field === dispatchField.field && typeof coerced === "string"
            ? normalizeEnumPositional(coerced, dispatchField.schema.enum ?? [])
            : coerced;
      }
    }
  }
  if (command.name === "connections_manage" && args.options["secret-stdin"]) {
    if (
      process.stdin.isTTY ||
      input.secret !== undefined ||
      raw === "-" ||
      !["create", "rotate"].includes(String(input.action))
    ) {
      throw new Error("Pipe a single credential to --secret-stdin for create or rotate, without --input - or another secret.");
    }
    input.secret = (await text(process.stdin)).trim();
  }
  const skipDefaultDatabaseId =
    (command.name === "connections_manage" && !["grant", "disconnect_here"].includes(String(input.action))) ||
    ((command.name === "browser_navigate" || command.name === "browser_tabs") &&
      typeof input.url === "string" &&
      /\/sites\/[^/]+\/[^/]+/.test(input.url)) ||
    (command.name === "browser_tabs" && input.action !== "new");
  if (
    !skipDefaultDatabaseId &&
    fields.some((f) => f.field === "databaseId") &&
    input.databaseId === undefined &&
    ctx.defaultDatabaseId
  ) {
    input.databaseId = ctx.defaultDatabaseId;
  }
  return input;
}

async function emitCommandOutput(
  command: ServerCommandSpec,
  output: unknown,
  ctx: CliContext,
  args: CliArgs,
): Promise<void> {
  const hasScreenshotOutput = hasScreenshotOutputCommand(command.name);
  if (command.name === "connections_connect" && !args.options.print) {
    const url = new URL((output as CommandOutput<"connections_connect">).url);
    if (
      url.origin !== new URL(ctx.requireServerUrl()).origin ||
      !/^https?:$/.test(url.protocol) ||
      !/^\/v1\/orgs\/[^/]+\/connections$/.test(url.pathname) ||
      !url.searchParams.has("connect")
    ) {
      throw new Error("The server returned an invalid account connection URL.");
    }
    ctx.io.openUrl?.(url.href);
  }
  if (command.name === "view_open" && !args.options.print) {
    const url = new URL((output as CommandOutput<"view_open">).url);
    if (
      url.origin !== new URL(ctx.requireServerUrl()).origin ||
      !/^https?:$/.test(url.protocol) ||
      !url.pathname.startsWith("/sites/")
    ) {
      throw new Error("The server returned an invalid view URL.");
    }
    ctx.io.openUrl?.(url.href);
  }
  if (command.name === "view_snapshot" && args.options.tree) {
    const { snapshot } = output as CommandOutput<"view_snapshot">;
    if (!snapshot) throw new Error("Open a fresh view link to inspect this page.");
    ctx.io.stdout(snapshot.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ""));
  } else if (hasScreenshotOutput) {
    const preview = output as { screenshotBase64: string; [key: string]: unknown };
    const { screenshotBase64, ...meta } = preview;
    const bytes = Buffer.from(screenshotBase64, "base64");
    const outPath = args.options[OUT_OPTION];
    if (typeof outPath === "string") {
      await writeFile(outPath, bytes);
      printJson(ctx.io, { ...meta, screenshotBytes: bytes.byteLength, savedTo: outPath });
    } else {
      printJson(ctx.io, { ...meta, screenshotBytes: bytes.byteLength });
    }
  } else {
    printJson(ctx.io, output);
  }
}

export async function executeServerCommand(
  spec: ServerExecutionSpec,
  ctx: CliContext,
  args: CliArgs,
): Promise<number> {
  const { command, fields, path, fixedAction, dispatchField } = spec;
  const input = await buildExecutionInput(spec, ctx, args);

  if (args.options["dry-run"] === true) {
    const validated = validateDryRunInput(command, input, path);
    printJson(ctx.io, {
      command: path.join(" "),
      toolName: command.name,
      dryRun: true,
      validated: true,
      input: redactSensitiveFields(validated),
    });
    return 0;
  }

  const hasActionDispatch = fixedAction !== undefined || dispatchField?.field === "action";
  if (isDestructiveInvocation(command, input, hasActionDispatch)) {
    const label =
      fixedAction === undefined && hasActionDispatch && typeof input.action === "string"
        ? `${path.join(" ")} ${input.action.replaceAll("_", "-")}`
        : path.join(" ");
    const confirmed = await confirmDestructiveAction(ctx, label, {
      force: args.options.force === true,
      details: { toolName: command.name, ...(fixedAction !== undefined ? { action: fixedAction } : {}) },
      supportsDryRun: true,
    });
    if (!confirmed) return 1;
  }

  if (
    fields.some((f) => f.field === "databaseId") &&
    typeof input.databaseId === "string" &&
    !input.databaseId.startsWith("db_")
  ) {
    input.databaseId = await ctx.resolveDatabaseId(input.databaseId);
  }

  const connection = await ctx.connect();
  const output = "inputSchema" in command
    ? await connection.callDiscovered(command, input)
    : await connection.call(command.name, input as CommandInput<typeof command.name>);

  await emitCommandOutput(command, output, ctx, args);

  const exitCode = EXIT_CODES[command.name as FlamingoCommandName] as
    | ((output: unknown, input: Record<string, unknown>) => number)
    | undefined;
  return exitCode?.(output, input) ?? 0;
}
