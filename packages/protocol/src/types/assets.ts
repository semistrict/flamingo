import { z } from "zod";
import { MAX_ASSET_BYTES } from "../limits.ts";
import type { RecordEnvelope } from "./records.ts";

/* ----------------------------- Assets ----------------------------- */

interface AssetMarker {
  $asset: string;
}

export interface ExpandedAsset extends AssetMarker {
  url: string;
  expiresAt: string;
  sizeBytes: number;
  mimeType: string;
  /**
   * The SHA-256 (hex) of the file's bytes, computed by Flamingo from the bytes it stored (a
   * single-request upload, a text edit, a copy); `null` when Flamingo never had the whole file pass
   * through it in one piece (an upload in parts, or straight to object storage). Never a value a
   * client declared.
   */
  sha256: string | null;
}

export const AssetIntentRequestSchema = z.object({
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().min(1).max(MAX_ASSET_BYTES),
});
export type AssetIntentRequest = z.infer<typeof AssetIntentRequestSchema>;

/** A new file awaiting its upload: every intent stores its own object (nothing is shared between files). */
export interface AssetIntentResponse {
  assetId: string;
  status: "staging";
  /** Upload in one request: `PUT` the whole file here, with exactly `uploadHeaders`. */
  uploadUrl?: string;
  uploadHeaders?: Record<string, string>;
  /** When the upload's URLs (single or multipart) stop working. */
  expiresAt?: string;
  /** Upload in parts instead (present in place of `uploadUrl` when the file is too large for one request). */
  multipart?: AssetMultipartUpload;
}

/**
 * A file uploaded through Flamingo in parts: `PUT` each part (in any order, concurrently, a part
 * again if its request failed) to its `url` with exactly its `headers`, then `POST` to
 * `complete.url`. To give up, `DELETE` `abort.url`. Every URL is signed and expires at the intent's
 * `expiresAt`.
 */
export interface AssetMultipartUpload {
  /** The size of every part but the last (which holds the rest). */
  partSizeBytes: number;
  /** Every part, in order: part `n` holds the file's bytes from `(n - 1) * partSizeBytes`. */
  parts: AssetUploadPart[];
  complete: { method: "POST"; url: string };
  abort: { method: "DELETE"; url: string };
}

interface AssetUploadPart {
  /** 1-based. */
  partNumber: number;
  /** The part's exact size: a body of any other size is refused. */
  sizeBytes: number;
  url: string;
  headers: Record<string, string>;
}

/**
 * The customer-supplied key an object is stored under (the object storage encrypts it with that
 * key and cannot read it without), and the id of the data key it was derived from.
 */
export interface ObjectEncryption {
  keyId: string;
  /** 32 raw bytes, unique to the object. Never put in a URL, a token or a response. */
  key: Uint8Array;
}

/** An object in asset storage, and the key it is stored under (`null`: stored without a customer key). */
export interface StoredObjectRef {
  objectKey: string;
  encryption: ObjectEncryption | null;
}

export const AssetTextEditSchema = z.object({
  target: z.string().min(1),
  replacement: z.string(),
  replaceAll: z.boolean().optional(),
});
export type AssetTextEdit = z.infer<typeof AssetTextEditSchema>;

export const EditRecordAssetInputSchema = z.object({
  path: z.string().min(1),
  field: z.string().min(1).default("asset"),
  edits: z.array(AssetTextEditSchema).min(1).max(100),
  ifVersion: z.number().int().positive().optional(),
  ignoreHtmlErrors: z.boolean().optional(),
});
export type EditRecordAssetInput = z.infer<typeof EditRecordAssetInputSchema>;

export interface EditRecordAssetResult {
  record: RecordEnvelope;
  previousAssetId: string;
  assetId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  replacements: number;
}

export const ReadRecordAssetInputSchema = z.object({
  path: z.string().min(1),
  field: z.string().min(1).default("asset"),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
  query: z.string().min(1).max(200).optional(),
  caseSensitive: z.boolean().optional(),
});
export type ReadRecordAssetInput = z.infer<typeof ReadRecordAssetInputSchema>;

export interface AssetTextMatch {
  line: number;
  column: number;
  snippet: string;
}

export interface ReadRecordAssetResult {
  assetId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  content: string;
  matches?: AssetTextMatch[];
}
