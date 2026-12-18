import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { parseCsvImport } from "@flamingo/core/csv";
import { FlamingoError, MAX_BATCH_OPS, parseCollectionPath, parseDocumentPath } from "@flamingo/protocol";
import { confirmDestructiveAction } from "../../agent-context.ts";
import { fetchSingleRecord } from "../../assets.ts";
import { printJson, requireDatabaseId, type CliCommand } from "../../cli-command.ts";
import { exportRecords, importRecords, parseImportPayload, readJsonObject, writeExportFile } from "../../records.ts";
import { parsePositiveInt } from "./shared.ts";

const recordsGetCommand: CliCommand = {
  path: ["records", "get"],
  category: "Records",
  summary: "Fetch a single record by document path",
  description:
    "Fetches one record by exact document path via `records_get` (evaluating Security Rules `allow get` rather than `allow list`), with automatic fallback to `records_query` against older servers.",
  positionals: [{ name: "path" }],
  async run(ctx, { positionals: [docPath] }) {
    const databaseId = await requireDatabaseId(ctx);
    const record = await fetchSingleRecord(await ctx.connect(), databaseId, docPath!);
    printJson(ctx.io, record);
  },
};

const recordsCreateCommand: CliCommand = {
  path: ["records", "create"],
  category: "Records",
  summary: "Create one record from inline JSON, @file, or - (stdin)",
  positionals: [{ name: "collection" }, { name: "data", optional: true }],
  options: {
    id: { type: "string", valueName: "id", description: "Optional document ID" },
    data: { type: "string", valueName: "json", description: "Record JSON object, @<file>, or - for stdin" },
    "idempotency-key": { type: "string", valueName: "key", description: "Idempotency key for safe retries" },
  },
  async run(ctx, { positionals: [collection, posData], options }) {
    const rawData = posData ?? (typeof options.data === "string" ? options.data : undefined);
    if (!rawData) {
      throw new FlamingoError("INVALID_QUERY", "Provide record JSON as the second argument or via --data.");
    }
    const cleanCollection = parseCollectionPath(collection!).collectionPath;
    const data = await readJsonObject(rawData, "record data");
    const databaseId = await requireDatabaseId(ctx);
    const res = await (await ctx.connect()).call("records_mutate", {
      databaseId,
      ...(typeof options["idempotency-key"] === "string" ? { idempotencyKey: options["idempotency-key"] } : {}),
      operations: [
        {
          op: "create",
          collection: cleanCollection,
          ...(typeof options.id === "string" ? { id: options.id } : {}),
          data,
        },
      ],
    });
    printJson(ctx.io, res.results[0] ?? res);
  },
};

const recordsUpdateCommand: CliCommand = {
  path: ["records", "update"],
  category: "Records",
  summary: "Update one record from inline JSON, @file, or - (stdin)",
  positionals: [{ name: "path" }, { name: "data", optional: true }],
  options: {
    data: { type: "string", valueName: "json", description: "Patch JSON object, @<file>, or - for stdin" },
    "if-version": { type: "string", valueName: "number", description: "Require current version (optimistic compare-and-swap)" },
    "idempotency-key": { type: "string", valueName: "key", description: "Idempotency key for safe retries" },
  },
  async run(ctx, { positionals: [docPath, posData], options }) {
    const rawData = posData ?? (typeof options.data === "string" ? options.data : undefined);
    if (!rawData) {
      throw new FlamingoError("INVALID_QUERY", "Provide patch JSON as the second argument or via --data.");
    }
    const { documentPath } = parseDocumentPath(docPath!);
    const data = await readJsonObject(rawData, "patch data");
    const ifVersion = parsePositiveInt(options["if-version"], "if-version");
    const databaseId = await requireDatabaseId(ctx);
    const res = await (await ctx.connect()).call("records_mutate", {
      databaseId,
      ...(typeof options["idempotency-key"] === "string" ? { idempotencyKey: options["idempotency-key"] } : {}),
      operations: [{ op: "update", path: documentPath, ...(ifVersion !== undefined ? { ifVersion } : {}), data }],
    });
    printJson(ctx.io, res.results[0] ?? res);
  },
};

const recordsDeleteCommand: CliCommand = {
  path: ["records", "delete"],
  category: "Records",
  summary: "Delete one record by document path",
  positionals: [{ name: "path" }],
  options: {
    "if-version": { type: "string", valueName: "number", description: "Require current version before deleting" },
    "idempotency-key": { type: "string", valueName: "key", description: "Idempotency key for safe retries" },
  },
  async run(ctx, { positionals: [docPath], options }) {
    const { documentPath } = parseDocumentPath(docPath!);
    const ifVersion = parsePositiveInt(options["if-version"], "if-version");
    const confirmed = await confirmDestructiveAction(ctx, `records delete ${documentPath}`, {
      force: options.force === true,
      supportsDryRun: false,
    });
    if (!confirmed) return 1;
    const databaseId = await requireDatabaseId(ctx);
    const res = await (await ctx.connect()).call("records_mutate", {
      databaseId,
      ...(typeof options["idempotency-key"] === "string" ? { idempotencyKey: options["idempotency-key"] } : {}),
      operations: [{ op: "delete", path: documentPath, ...(ifVersion !== undefined ? { ifVersion } : {}) }],
    });
    printJson(ctx.io, res.results[0] ?? res);
  },
};

const recordsExportCommand: CliCommand = {
  path: ["records", "export"],
  category: "Records",
  summary: "Export records (database, subtree, or collection) to NDJSON or JSON",
  positionals: [{ name: "out", optional: true }],
  options: {
    collection: { type: "string", valueName: "path", description: "Export one collection (or collection group)" },
    "collection-group": { type: "boolean", description: "Treat --collection as a collection group name" },
    tree: { type: "string", valueName: "prefix", description: "Export recursively under this prefix (default '*' for whole DB)" },
    format: { type: "string", valueName: "ndjson|json", description: "Output format: ndjson (default) or json" },
    "include-system": { type: "boolean", description: "Include reserved flamingo:* collections (e.g. flamingo:pages)" },
  },
  async run(ctx, { positionals: [outFile], options }) {
    const formatRaw = typeof options.format === "string" ? options.format.toLowerCase() : "ndjson";
    if (formatRaw !== "ndjson" && formatRaw !== "json") {
      throw new FlamingoError("INVALID_QUERY", "--format must be 'ndjson' or 'json'.");
    }
    const databaseId = await requireDatabaseId(ctx);
    const records = await exportRecords(await ctx.connect(), databaseId, {
      collection: typeof options.collection === "string" ? options.collection : undefined,
      collectionGroup: options["collection-group"] === true,
      tree: typeof options.tree === "string" ? options.tree : undefined,
      includeSystem: options["include-system"] === true,
    });
    const content = await writeExportFile(records, outFile, formatRaw);
    if (!outFile || outFile === "-") {
      if (content) ctx.io.stdout(content.trimEnd());
    } else {
      printJson(ctx.io, { exported: records.length, outFile, format: formatRaw });
    }
  },
};

const recordsImportCommand: CliCommand = {
  path: ["records", "import"],
  category: "Records",
  summary: "Import records from CSV, NDJSON, JSON array, or seed.json (or - for stdin)",
  supportsDryRun: true,
  positionals: [{ name: "file" }],
  options: {
    format: { type: "string", valueName: "csv|json|ndjson", description: "Detect CSV by .csv extension, or specify csv for stdin" },
    collection: { type: "string", description: "Target collection for CSV rows" },
    "id-column": { type: "string", description: "CSV column containing unique document keys (required for upsert)" },
    "all-text": { type: "boolean", description: "Keep CSV cells as strings, including empty cells" },
    mode: { type: "string", valueName: "create|upsert", description: "Write mode: create (default) or upsert existing paths" },
    checkpoint: { type: "boolean", description: "Capture a PITR checkpoint before importing" },
  },
  async run(ctx, { positionals: [file], options }) {
    const modeRaw = typeof options.mode === "string" ? options.mode.toLowerCase() : "create";
    if (modeRaw !== "create" && modeRaw !== "upsert") {
      throw new FlamingoError("INVALID_QUERY", "--mode must be 'create' or 'upsert'.");
    }
    const source = file === "-" ? await text(process.stdin) : await readFile(file!, "utf8");
    const format = options.format ?? (file?.toLowerCase().endsWith(".csv") ? "csv" : "json");
    if (format !== "csv" && format !== "json" && format !== "ndjson") {
      throw new FlamingoError("INVALID_QUERY", "Expected --format csv, json or ndjson.");
    }
    if (format !== "csv" && (options.collection || options["id-column"] || options["all-text"])) {
      throw new FlamingoError("INVALID_QUERY", "CSV options require a .csv file or --format csv.");
    }
    if (format === "csv" && !options.collection) {
      throw new FlamingoError("INVALID_QUERY", "CSV import requires --collection.");
    }
    if (format === "csv" && modeRaw === "upsert" && !options["id-column"]) {
      throw new FlamingoError("INVALID_QUERY", "CSV upsert requires --id-column.");
    }
    const csv = format === "csv" ? parseCsvImport(source, String(options.collection), {
      ...(typeof options["id-column"] === "string" ? { idColumn: options["id-column"] } : {}),
      allText: options["all-text"] === true,
    }) : undefined;
    const entries = csv?.records ?? parseImportPayload(source);
    // Counting creates is entirely local. Upsert previews need to read the destination.
    const dryRun = options["dry-run"] === true;
    const result = dryRun && modeRaw === "create"
      ? { total: entries.length, created: entries.length, updated: 0, batches: Math.ceil(entries.length / MAX_BATCH_OPS), dryRun }
      : await importRecords(await ctx.connect(), await requireDatabaseId(ctx), entries, {
          mode: modeRaw,
          checkpoint: options.checkpoint === true,
          dryRun,
        });
    printJson(ctx.io, csv && result.dryRun ? { ...result, columns: csv.columns, preview: entries.slice(0, 3) } : result);
  },
};

export const RECORDS_COMMANDS = [
  recordsGetCommand,
  recordsCreateCommand,
  recordsUpdateCommand,
  recordsDeleteCommand,
  recordsExportCommand,
  recordsImportCommand,
] as const;
