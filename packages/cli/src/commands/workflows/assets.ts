import { AssetTextEditSchema, FlamingoError } from "@flamingo/protocol";
import { z } from "zod";
import { downloadRecordAsset, putLocalAsset } from "../../assets.ts";
import { printJson, requireDatabaseId, type CliCommand } from "../../cli-command.ts";
import { readJsonInput, readJsonObject } from "../../records.ts";
import { parsePositiveInt } from "./shared.ts";

const assetsPutCommand: CliCommand = {
  path: ["assets", "put"],
  category: "Assets",
  summary: "Upload a local file (or - for stdin) as an asset (up to 5 GiB)",
  description:
    "Automatically chooses single-step upload (< 1 MiB) or a 2-phase upload intent (>= 1 MiB): one PUT to its upload URL, or, when the intent says so, the file in parts (4 at a time, each retried up to 3 times, the upload aborted if a part cannot be sent). A local file is read from disk part by part. Optionally attach the resulting { $asset } directly to a record field with --attach.",
  positionals: [{ name: "file" }],
  options: {
    filename: { type: "string", valueName: "name", description: "Override asset filename (default: file basename)" },
    "mime-type": { type: "string", valueName: "type", description: "Override MIME type (default: inferred from extension)" },
    attach: { type: "string", valueName: "docPath", description: "Attach { $asset } to this record path after upload" },
    field: { type: "string", valueName: "name", description: "Field name for --attach (default 'asset')" },
    "if-version": { type: "string", valueName: "number", description: "Optimistic concurrency version for --attach" },
  },
  async run(ctx, { positionals: [file], options }) {
    const databaseId = await requireDatabaseId(ctx);
    const result = await putLocalAsset(await ctx.connect(), databaseId, {
      file: file!,
      filename: typeof options.filename === "string" ? options.filename : undefined,
      mimeType: typeof options["mime-type"] === "string" ? options["mime-type"] : undefined,
      attachPath: typeof options.attach === "string" ? options.attach : undefined,
      field: typeof options.field === "string" ? options.field : undefined,
      ifVersion: parsePositiveInt(options["if-version"], "if-version"),
      fetch: ctx.fetch,
    });
    printJson(ctx.io, result);
  },
};

const assetsDownloadCommand: CliCommand = {
  path: ["assets", "download"],
  category: "Assets",
  summary: "Download a record's $asset field to a local file (or - for stdout)",
  positionals: [{ name: "path" }, { name: "out", optional: true }],
  options: {
    field: { type: "string", valueName: "name", description: "Field path containing the $asset (default 'asset')" },
  },
  async run(ctx, { positionals: [docPath, outFile], options }) {
    const databaseId = await requireDatabaseId(ctx);
    const { result, bytes } = await downloadRecordAsset(await ctx.connect(), databaseId, {
      docPath: docPath!,
      field: typeof options.field === "string" ? options.field : undefined,
      outFile,
      fetch: ctx.fetch,
    });
    if (result.outFile === "-") {
      if (ctx.io.stdoutBytes) ctx.io.stdoutBytes(bytes);
      else process.stdout.write(bytes);
      return;
    }
    printJson(ctx.io, result);
  },
};

const assetsEditCommand: CliCommand = {
  path: ["assets", "edit"],
  category: "Assets",
  summary: "Atomically apply exact find/replace edits to a record's text $asset field",
  positionals: [{ name: "path", optional: true }],
  options: {
    path: { type: "string", valueName: "docPath", description: "Document path containing the $asset field" },
    field: { type: "string", valueName: "name", description: "Field name containing the $asset (default 'asset')" },
    edits: { type: "string", valueName: "json", description: "JSON array of { target, replacement, replaceAll? } (@<file> or -)" },
    "if-version": { type: "string", valueName: "number", description: "Optimistic concurrency version" },
    "ignore-html-errors": { type: "boolean", description: "Override HTML lint/validation errors when editing an HTML page" },
    input: { type: "string", valueName: "json", description: "The whole input as JSON (@<file>, or - for stdin)" },
  },
  async run(ctx, { positionals: [posPath], options }) {
    const input: Record<string, unknown> = { action: "edit" };
    if (typeof options.input === "string") {
      Object.assign(input, await readJsonObject(options.input, "--input"));
      input.action = "edit";
    }
    const path = posPath ?? (typeof options.path === "string" ? options.path : undefined);
    if (path) input.path = path;
    if (typeof options.field === "string") input.field = options.field;
    if (typeof options.edits === "string") {
      const parsed = z.array(AssetTextEditSchema).min(1).max(100).safeParse(await readJsonInput(options.edits, "--edits"));
      if (!parsed.success) {
        throw new FlamingoError("INVALID_QUERY", `Invalid --edits:\n${z.prettifyError(parsed.error)}`);
      }
      input.edits = parsed.data;
    }
    const ifVersion = parsePositiveInt(options["if-version"], "if-version");
    if (ifVersion !== undefined) input.ifVersion = ifVersion;
    if (options["ignore-html-errors"] === true) input.ignoreHtmlErrors = true;
    if (input.databaseId === undefined) input.databaseId = await requireDatabaseId(ctx);
    else if (typeof input.databaseId === "string" && !input.databaseId.startsWith("db_")) {
      input.databaseId = await ctx.resolveDatabaseId(input.databaseId);
    }
    const res = await (await ctx.connect()).call("assets_write", input as never);
    printJson(ctx.io, res);
  },
};

export const ASSETS_COMMANDS = [assetsPutCommand, assetsDownloadCommand, assetsEditCommand] as const;
