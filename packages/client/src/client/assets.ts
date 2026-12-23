import type { AssetTextEdit, EditRecordAssetResult, ReadRecordAssetResult } from "@flamingo/protocol";
import type { FlamingoTransport } from "../transport.ts";

/** Pending Asset wrapper resolved automatically by `@flamingo/client` on write. */
export class AssetUpload {
  readonly kind = "flamingo_asset_upload" as const;
  readonly data: Blob | Uint8Array;
  readonly filename: string;
  readonly mimeType: string;

  constructor(data: Blob | Uint8Array, filename: string, mimeType: string) {
    this.data = data;
    this.filename = filename;
    this.mimeType = mimeType;
  }
}

export const Asset = {
  fromFile(file: File): AssetUpload {
    return new AssetUpload(file, file.name, file.type || "application/octet-stream");
  },
  fromBlob(blob: Blob, filename: string, mimeType?: string): AssetUpload {
    return new AssetUpload(blob, filename, mimeType ?? (blob.type || "application/octet-stream"));
  },
  fromBytes(bytes: Uint8Array, filename: string, mimeType = "application/octet-stream"): AssetUpload {
    return new AssetUpload(bytes, filename, mimeType);
  },
};

export function hasAssetUpload(node: unknown): boolean {
  if (node instanceof AssetUpload) return true;
  if (Array.isArray(node)) return node.some((item) => hasAssetUpload(item));
  if (node !== null && typeof node === "object") {
    for (const v of Object.values(node as Record<string, unknown>)) {
      if (hasAssetUpload(v)) return true;
    }
  }
  return false;
}

export async function resolveAssets(
  node: unknown,
  uploadAsset: (asset: AssetUpload) => Promise<{ $asset: string }>,
): Promise<unknown> {
  if (node instanceof AssetUpload) {
    return uploadAsset(node);
  }
  if (Array.isArray(node)) {
    return Promise.all(node.map((item) => resolveAssets(item, uploadAsset)));
  }
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] = await resolveAssets(v, uploadAsset);
    }
    return out;
  }
  return node;
}

export async function readRecordAssetText(
  transport: FlamingoTransport,
  input: {
    path: string;
    field?: string;
    startLine?: number;
    endLine?: number;
    query?: string;
    caseSensitive?: boolean;
  },
): Promise<ReadRecordAssetResult> {
  return transport.withDatabase((db) =>
    db.readAssetText({
      path: input.path,
      field: input.field ?? "asset",
      startLine: input.startLine,
      endLine: input.endLine,
      query: input.query,
      caseSensitive: input.caseSensitive,
    }),
  );
}

export async function editRecordAsset(
  transport: FlamingoTransport,
  input: {
    path: string;
    field?: string;
    edits: AssetTextEdit[];
    ifVersion?: number;
  },
): Promise<EditRecordAssetResult> {
  return transport.withDatabase((db) =>
    db.editAsset({
      path: input.path,
      field: input.field ?? "asset",
      edits: input.edits,
      ifVersion: input.ifVersion,
    }),
  );
}
