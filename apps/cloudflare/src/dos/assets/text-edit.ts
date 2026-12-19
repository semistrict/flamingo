import {
  createId,
  EditRecordAssetInputSchema,
  FlamingoError,
  parseDocumentPath,
  ReadRecordAssetInputSchema,
  type AuthContext,
  type EditRecordAssetInput,
  type EditRecordAssetResult,
  type ReadRecordAssetInput,
  type ReadRecordAssetResult,
} from "@flamingo/protocol";
import {
  applyAssetTextEdits,
  buildAssetFieldUpdatePatch,
  getAssetIdAtField,
  isEditableTextMime,
  MAX_EDITABLE_ASSET_BYTES,
  readAssetTextSlice,
} from "@flamingo/core";
import { editableAssetRowSync, storeVerifiedAsset } from "./storage.ts";
import type { AssetStoreContext } from "./types.ts";

/** Read a line slice and/or search matches inside a text-based `$asset` field on a record. */
export async function readRecordAssetText(
  ctx: AssetStoreContext,
  auth: AuthContext,
  rawInput: ReadRecordAssetInput,
): Promise<ReadRecordAssetResult> {
  const meta = ctx.deps.assertOrg(auth);
  const hydrated = ctx.deps.hydrateAuth(auth);
  await ctx.deps.ensureQuota(meta, 1);

  const parsedInput = ReadRecordAssetInputSchema.safeParse(rawInput);
  if (!parsedInput.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid readRecordAssetText input: ${parsedInput.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  const input = parsedInput.data;
  const parsedPath = parseDocumentPath(input.path);
  const rec = ctx.deps.getRecordSync(parsedPath.documentPath);
  if (!rec) {
    throw new FlamingoError("NOT_FOUND", `Record '${parsedPath.documentPath}' not found.`);
  }
  ctx.deps.rules().assertAllowed({ method: "get", path: rec.path, auth: hydrated, resource: rec });

  const assetId = getAssetIdAtField(rec.data, input.field);
  if (!assetId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Field '${input.field}' on '${rec.path}' does not hold an accessible { $asset } reference.`,
    );
  }

  const assetRow = editableAssetRowSync(ctx, assetId);
  if (!assetRow) {
    throw new FlamingoError("NOT_FOUND", `Asset '${assetId}' not found.`);
  }
  if (!isEditableTextMime(assetRow.mime_type)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Asset '${assetRow.filename}' (${assetRow.mime_type}) is binary; only text-based assets support text inspection and partial edits.`,
    );
  }
  if (assetRow.size_bytes > MAX_EDITABLE_ASSET_BYTES) {
    throw new FlamingoError(
      "ASSET_TOO_LARGE",
      `Asset '${assetRow.filename}' (${assetRow.size_bytes} bytes) exceeds the 10 MiB limit for partial text operations.`,
    );
  }

  const text = await ctx.deps.objects.readText(assetRow);
  if (text === null) {
    throw new FlamingoError("NOT_FOUND", `The stored object of asset '${assetId}' is missing.`);
  }
  const slice = readAssetTextSlice(text, {
    startLine: input.startLine,
    endLine: input.endLine,
    query: input.query,
    caseSensitive: input.caseSensitive,
  });

  ctx.deps.chargeUsageSync(hydrated, "op.read", 1);

  return {
    assetId: assetRow.id,
    filename: assetRow.filename,
    mimeType: assetRow.mime_type,
    sizeBytes: assetRow.size_bytes,
    ...slice,
  };
}

/**
 * Atomically apply partial find/replace edits to a text-based `$asset` field on a record,
 * store the edited text as a new file (its own immutable object), and swap `{ $asset }` on the
 * record with Security Rules authorization, version checking, ref-counting, and LiveQuery dispatch.
 */
export async function editRecordAsset(
  ctx: AssetStoreContext,
  auth: AuthContext,
  rawInput: EditRecordAssetInput,
): Promise<EditRecordAssetResult> {
  const meta = ctx.deps.assertOrg(auth);
  const hydrated = ctx.deps.hydrateAuth(auth);
  await ctx.deps.ensureQuota(meta, 2);

  const parsedInput = EditRecordAssetInputSchema.safeParse(rawInput);
  if (!parsedInput.success) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid editRecordAsset input: ${parsedInput.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  const input = parsedInput.data;
  const parsedPath = parseDocumentPath(input.path);

  const existingRec = ctx.deps.getRecordSync(parsedPath.documentPath);
  if (!existingRec) {
    throw new FlamingoError("NOT_FOUND", `Record '${parsedPath.documentPath}' not found.`);
  }
  if (input.ifVersion !== undefined && existingRec.version !== input.ifVersion) {
    throw new FlamingoError(
      "VERSION_CONFLICT",
      `Version mismatch on '${parsedPath.documentPath}': expected v${input.ifVersion}, found v${existingRec.version}.`,
    );
  }

  // Fail fast before uploading; `updateRecord` re-authorizes with the final document data.
  ctx.deps.rules().assertAllowed({
    method: "update",
    path: existingRec.path,
    auth: hydrated,
    resource: existingRec,
    requestData: existingRec.data,
  });

  const previousAssetId = getAssetIdAtField(existingRec.data, input.field);
  if (!previousAssetId) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Field '${input.field}' on '${existingRec.path}' does not hold a { $asset } reference.`,
    );
  }

  const assetRow = editableAssetRowSync(ctx, previousAssetId);
  if (!assetRow) {
    throw new FlamingoError("NOT_FOUND", `Asset '${previousAssetId}' not found.`);
  }
  if (!isEditableTextMime(assetRow.mime_type)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Asset '${assetRow.filename}' (${assetRow.mime_type}) is binary; only text-based assets support partial find/replace edits.`,
    );
  }
  if (assetRow.size_bytes > MAX_EDITABLE_ASSET_BYTES) {
    throw new FlamingoError(
      "ASSET_TOO_LARGE",
      `Asset '${assetRow.filename}' (${assetRow.size_bytes} bytes) exceeds the 10 MiB limit for partial text edits.`,
    );
  }

  const sourceText = await ctx.deps.objects.readText(assetRow);
  if (sourceText === null) {
    throw new FlamingoError("NOT_FOUND", `The stored object of asset '${previousAssetId}' is missing.`);
  }
  const { content, replacements } = applyAssetTextEdits(sourceText, input.edits);

  // Lint/validate resulting HTML when partially editing a `flamingo:pages` HTML asset
  await ctx.deps.validatePageHtmlIfNeeded(existingRec.collection, existingRec.data, {
    ignoreHtmlErrors: input.ignoreHtmlErrors,
    assetText: content,
    mimeType: assetRow.mime_type,
  });

  const newBytes = new TextEncoder().encode(content);
  if (newBytes.byteLength > MAX_EDITABLE_ASSET_BYTES) {
    throw new FlamingoError(
      "ASSET_TOO_LARGE",
      `Edited asset (${newBytes.byteLength} bytes) exceeds the 10 MiB partial-edit limit.`,
    );
  }
  // The edited text is a new file with its own object.
  const newAssetId = createId("asset");
  await storeVerifiedAsset(ctx, hydrated, {
    assetId: newAssetId,
    filename: assetRow.filename,
    mimeType: assetRow.mime_type,
    bytes: newBytes,
  });

  const patch = buildAssetFieldUpdatePatch(existingRec.data, input.field, newAssetId);
  const updatedRecord = await ctx.deps.updateRecord(auth, existingRec.path, patch, {
    ifVersion: input.ifVersion ?? existingRec.version,
    // Already validated above against `content` (or explicitly overridden by caller)
    ignoreHtmlErrors: true,
  });

  return {
    record: updatedRecord,
    previousAssetId,
    assetId: newAssetId,
    filename: assetRow.filename,
    mimeType: assetRow.mime_type,
    sizeBytes: newBytes.byteLength,
    replacements,
  };
}
