import { parseRules, printRules, sha256Hex } from "@flamingo/core";
import {
  doNames,
  MAX_PROXY_ASSET_BYTES,
  MAX_QUERY_LIMIT,
  RESERVED_PAGES_COLLECTION,
  type AuthContext,
  type CompositeIndexSpec,
  type CustomResourceType,
  type ExpandedAsset,
  type FullTextFieldsSpec,
  type QueryResponse,
  type RecordEnvelope,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import { assetStore } from "../../asset-store.ts";
import type { buildFlamingoBackend } from "../../backend.ts";
import type { Env } from "../../env.ts";

export const INLINE_TEXT_MAX_BYTES = 64 * 1024;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type SyncBackend = ReturnType<typeof buildFlamingoBackend>;

export interface LiveApiRecord {
  id: string;
  name?: string;
  description?: string;
  hosts: string[];
  paths?: string[];
  methods?: string[];
  auth: Record<string, unknown>;
  gatekeeperBinding?: string;
  resourceTypes?: CustomResourceType[];
}

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  const raw = textEncoder.encode(text);
  const out = new Uint8Array(new ArrayBuffer(raw.byteLength));
  out.set(raw);
  return out;
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function isoToUnixSec(iso: string | undefined, fallback: number): number {
  if (!iso) return fallback;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : fallback;
}

export function asExpandedAsset(value: unknown): ExpandedAsset | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.$asset !== "string") return null;
  return rec as unknown as ExpandedAsset;
}

export async function pageIdForRoute(route: string): Promise<string> {
  return `pg_${(await sha256Hex(route)).slice(0, 20)}`;
}

export function isHtmlType(contentType: string): boolean {
  return contentType.toLowerCase().includes("text/html");
}

export function canonicalizeRules(source: string): string {
  try {
    return printRules(parseRules(source)).trim();
  } catch {
    return source.trim();
  }
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

export function normalizeIndexes(indexes: readonly CompositeIndexSpec[]): CompositeIndexSpec[] {
  return [...indexes]
    .map((idx) => ({
      name: idx.name,
      collection: idx.collection,
      collectionGroup: Boolean(idx.collectionGroup),
      fields: idx.fields.map((f) => ({ field: f.field, dir: f.dir ?? "asc" })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function normalizeMatchFields<T extends { match: string; fields: string[] }>(specs: readonly T[]): T[] {
  return [...specs]
    .map((s) => ({ ...s, fields: [...s.fields].sort() }))
    .sort((a, b) => a.match.localeCompare(b.match));
}

export function normalizeFullTextFields(specs: readonly FullTextFieldsSpec[]): FullTextFieldsSpec[] {
  return normalizeMatchFields(specs.map(({ match, fields }) => ({ match, fields })));
}

export function normalizeVectorFields(specs: readonly VectorFieldsSpec[]): VectorFieldsSpec[] {
  return [...specs]
    .map((s) => ({
      match: s.match,
      fields: Object.fromEntries(
        Object.entries(s.fields)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, { dimensions: v.dimensions, metric: v.metric ?? "cosine" }]),
      ),
    }))
    .sort((a, b) => a.match.localeCompare(b.match));
}

export async function listAllPageRecords(
  backend: SyncBackend,
  auth: AuthContext,
  databaseId: string,
): Promise<RecordEnvelope[]> {
  const records: RecordEnvelope[] = [];
  let cursor: string | null = null;
  do {
    const page: QueryResponse = await backend.recordsQuery(auth, {
      databaseId,
      query: {
        collection: RESERVED_PAGES_COLLECTION,
        collectionGroup: false,
        recursive: false,
        limit: MAX_QUERY_LIMIT,
        cursor,
        explain: false,
      },
    });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

export async function readAssetBytes(
  env: Env,
  orgId: string,
  databaseId: string,
  assetId: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const db = env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
  const obj = await db.assetObject({ assetId }, "read");
  const stored = await assetStore(env).get(obj.ref);
  if (!stored || !stored.body) return null;
  const buf = await new Response(stored.body).arrayBuffer();
  return new Uint8Array(buf);
}

export async function uploadSyncAsset(
  env: Env,
  auth: AuthContext,
  databaseId: string,
  input: { filename: string; mimeType: string; bytes: Uint8Array<ArrayBuffer> },
): Promise<{ assetId: string; sha256: string }> {
  const db = env.DATABASE_DO.getByName(doNames.database(auth.orgId, databaseId));
  if (input.bytes.byteLength < MAX_PROXY_ASSET_BYTES) {
    const staged = await db.uploadSmallAsset(auth, input);
    return { assetId: staged.assetId, sha256: staged.sha256 };
  }
  const intent = await db.createAssetIntent(auth, {
    filename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  });
  const target = { assetId: intent.assetId };
  const object = await db.assetObject(target, "upload");
  const sha256 = await sha256Hex(input.bytes);
  await assetStore(env).put(object.ref, input.bytes, {
    contentType: input.mimeType,
    sizeBytes: input.bytes.byteLength,
  });
  await db.assetUploadStored(target, object.ref.objectKey, sha256);
  return { assetId: intent.assetId, sha256 };
}
