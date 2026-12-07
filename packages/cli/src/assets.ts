import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import { buffer } from "node:stream/consumers";
import { sha256Hex } from "@flamingo/core";
import {
  FlamingoError,
  MAX_PROXY_ASSET_BYTES,
  parseDocumentPath,
  uploadIntentBody,
  type AssetIntentResponse,
  type RecordEnvelope,
  type UploadBody,
} from "@flamingo/protocol";
import type { FlamingoConnection } from "./connection.ts";

export interface MimeInfo {
  type: string;
  text: boolean;
}

const MIME_BY_EXT: Record<string, MimeInfo> = {
  ".html": { type: "text/html; charset=utf-8", text: true },
  ".htm": { type: "text/html; charset=utf-8", text: true },
  ".js": { type: "application/javascript; charset=utf-8", text: true },
  ".mjs": { type: "application/javascript; charset=utf-8", text: true },
  ".cjs": { type: "application/javascript; charset=utf-8", text: true },
  ".css": { type: "text/css; charset=utf-8", text: true },
  ".json": { type: "application/json; charset=utf-8", text: true },
  ".map": { type: "application/json; charset=utf-8", text: true },
  ".webmanifest": { type: "application/manifest+json; charset=utf-8", text: true },
  ".svg": { type: "image/svg+xml", text: true },
  ".txt": { type: "text/plain; charset=utf-8", text: true },
  ".md": { type: "text/markdown; charset=utf-8", text: true },
  ".csv": { type: "text/csv; charset=utf-8", text: true },
  ".xml": { type: "application/xml; charset=utf-8", text: true },
  ".yaml": { type: "application/yaml; charset=utf-8", text: true },
  ".yml": { type: "application/yaml; charset=utf-8", text: true },
  ".png": { type: "image/png", text: false },
  ".jpg": { type: "image/jpeg", text: false },
  ".jpeg": { type: "image/jpeg", text: false },
  ".webp": { type: "image/webp", text: false },
  ".avif": { type: "image/avif", text: false },
  ".gif": { type: "image/gif", text: false },
  ".ico": { type: "image/x-icon", text: false },
  ".woff2": { type: "font/woff2", text: false },
  ".woff": { type: "font/woff", text: false },
  ".ttf": { type: "font/ttf", text: false },
  ".otf": { type: "font/otf", text: false },
  ".wasm": { type: "application/wasm", text: false },
  ".pdf": { type: "application/pdf", text: false },
  ".mp3": { type: "audio/mpeg", text: false },
  ".mp4": { type: "video/mp4", text: false },
  ".webm": { type: "video/webm", text: false },
  ".zip": { type: "application/zip", text: false },
};

export function inferMime(filename: string): MimeInfo {
  const ext = extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] ?? { type: "application/octet-stream", text: false };
}

export interface UploadBytesResult {
  assetId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  /** The SHA-256 (hex) of the local file, computed here as it was read. */
  sha256: string;
}

/**
 * Upload a file as a Flamingo asset: in one step when `< 1 MiB`, else through an upload intent
 * (one `PUT`, or in parts with bounded concurrency, retries and an abort on failure; see
 * `uploadIntentBody`). A `Blob` (e.g. a local file opened with `openAsBlob`) is read part by part,
 * never into memory as a whole.
 */
export async function uploadAsset(
  connection: FlamingoConnection,
  databaseId: string,
  input: {
    body: UploadBody;
    filename: string;
    mimeType?: string;
    fetch?: typeof globalThis.fetch;
  },
): Promise<UploadBytesResult> {
  const mimeType = input.mimeType ?? inferMime(input.filename).type;
  const sha256 = await bodySha256(input.body);
  const sizeBytes = input.body instanceof Uint8Array ? input.body.byteLength : input.body.size;

  if (sizeBytes < MAX_PROXY_ASSET_BYTES) {
    const bytes = input.body instanceof Uint8Array ? input.body : new Uint8Array(await input.body.arrayBuffer());
    const staged = (await connection.call("assets_write", {
      databaseId,
      action: "upload",
      filename: input.filename,
      mimeType,
      contentBase64: Buffer.from(bytes).toString("base64"),
    })) as { assetId: string };
    return { assetId: staged.assetId, filename: input.filename, mimeType, sizeBytes, sha256 };
  }

  const intent = (await connection.call("assets_write", {
    databaseId,
    action: "upload",
    filename: input.filename,
    mimeType,
    sizeBytes,
  })) as AssetIntentResponse;
  await uploadIntentBody(intent, input.body, { filename: input.filename, ...(input.fetch ? { fetch: input.fetch } : {}) });
  return { assetId: intent.assetId, filename: input.filename, mimeType, sizeBytes, sha256 };
}

/** The SHA-256 (hex) of the file's bytes, read as a stream. */
async function bodySha256(body: UploadBody): Promise<string> {
  if (body instanceof Uint8Array) return sha256Hex(body);
  const hash = createHash("sha256");
  for await (const chunk of body.stream()) hash.update(chunk);
  return hash.digest("hex");
}

export interface PutLocalAssetOptions {
  file: string;
  filename?: string;
  mimeType?: string;
  attachPath?: string;
  field?: string;
  ifVersion?: number;
  fetch?: typeof globalThis.fetch;
}

export interface PutLocalAssetResult extends UploadBytesResult {
  attachedTo?: { path: string; field: string };
}

/** Upload a local file (or `-` for stdin) as an asset, optionally attaching it to a record field. */
export async function putLocalAsset(
  connection: FlamingoConnection,
  databaseId: string,
  options: PutLocalAssetOptions,
): Promise<PutLocalAssetResult> {
  const fromStdin = options.file === "-";
  // A file is read from disk part by part as it uploads; stdin can only be read once, so it is buffered.
  const body: UploadBody = fromStdin ? new Uint8Array(await buffer(process.stdin)) : await openAsBlob(options.file);
  const filename = options.filename ?? (fromStdin ? "upload.bin" : basename(options.file));
  if ((body instanceof Uint8Array ? body.byteLength : body.size) === 0) {
    throw new FlamingoError("INVALID_QUERY", `File '${options.file}' is empty; assets must be at least 1 byte.`);
  }

  const uploaded = await uploadAsset(connection, databaseId, {
    body,
    filename,
    mimeType: options.mimeType,
    fetch: options.fetch,
  });

  if (options.attachPath) {
    const { documentPath } = parseDocumentPath(options.attachPath);
    const field = options.field ?? "asset";
    await connection.call("records_mutate", {
      databaseId,
      operations: [
        {
          op: "update",
          path: documentPath,
          ...(options.ifVersion !== undefined ? { ifVersion: options.ifVersion } : {}),
          data: { [field]: { $asset: uploaded.assetId } },
        },
      ],
    });
    return { ...uploaded, attachedTo: { path: documentPath, field } };
  }

  return uploaded;
}

/** Resolve a nested dot-separated field inside a record's `data` object. */
function getNestedField(data: Record<string, unknown>, fieldPath: string): unknown {
  let current: unknown = data;
  for (const part of fieldPath.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export interface ExpandedAssetField {
  $asset: string;
  url?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** Computed by Flamingo from the stored bytes; `null` when it never had them in one piece (see `ExpandedAsset`). */
  sha256?: string | null;
}

export function asExpandedAsset(value: unknown): ExpandedAssetField | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.$asset !== "string") return undefined;
  return obj as unknown as ExpandedAssetField;
}

export async function fetchSingleRecord(
  connection: FlamingoConnection,
  databaseId: string,
  docPath: string,
): Promise<RecordEnvelope> {
  const parsed = parseDocumentPath(docPath);
  const page = await connection.call("records_query", {
    databaseId,
    collection: parsed.collectionPath,
    where: { id: { $eq: parsed.id } },
    limit: 1,
  });
  const record = page.records[0];
  if (!record) {
    throw new FlamingoError("NOT_FOUND", `Record '${parsed.documentPath}' not found.`);
  }
  return record;
}

export interface DownloadAssetResult {
  assetId: string;
  path: string;
  field: string;
  outFile: string;
  sizeBytes: number;
  mimeType?: string;
}

/**
 * Download an expanded `$asset` field from a record to a local file (or return raw bytes when `outFile === "-"`).
 */
export async function downloadRecordAsset(
  connection: FlamingoConnection,
  databaseId: string,
  options: {
    docPath: string;
    field?: string;
    outFile?: string;
    fetch?: typeof globalThis.fetch;
  },
): Promise<{ result: DownloadAssetResult; bytes: Uint8Array }> {
  const field = options.field ?? "asset";
  const record = await fetchSingleRecord(connection, databaseId, options.docPath);
  const asset = asExpandedAsset(getNestedField(record.data, field));
  if (!asset) {
    throw new FlamingoError("NOT_FOUND", `Field '${field}' on '${record.path}' is not an $asset.`);
  }
  if (!asset.url) {
    throw new FlamingoError(
      "ASSET_NOT_UPLOADED",
      `Asset '${asset.$asset}' on '${record.path}.${field}' did not include a signed download URL.`,
      { hint: "Ensure the asset finished uploading (an upload intent's file has no URL until its record commits it)." },
    );
  }
  const fetchFn = options.fetch ?? globalThis.fetch;
  const res = await fetchFn(asset.url);
  if (!res.ok) {
    throw new FlamingoError("INTERNAL_ERROR", `Downloading asset '${asset.$asset}' failed with HTTP ${res.status}.`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const outFile = options.outFile ?? (asset.filename ? basename(asset.filename) : `${asset.$asset}.bin`);
  if (outFile !== "-") {
    await mkdir(dirname(outFile), { recursive: true });
    await writeFile(outFile, bytes);
  }
  return {
    bytes,
    result: {
      assetId: asset.$asset,
      path: record.path,
      field,
      outFile,
      sizeBytes: bytes.byteLength,
      ...(asset.mimeType ? { mimeType: asset.mimeType } : {}),
    },
  };
}
