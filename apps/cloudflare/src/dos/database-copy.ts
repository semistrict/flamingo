import {
  FlamingoError,
  MAX_TEMPLATE_DATA_BYTES,
  MAX_TEMPLATE_RECORDS,
  type DatabaseCopyAsset,
  type DatabaseCopyPage,
} from "@flamingo/protocol";
import { clearIdentityValues, extractAssetIds, extractDbRefs, stripSecrets } from "@flamingo/core";
import type { ColumnCodec } from "./data-codec.ts";
import type { DatabaseObjects } from "./database-objects.ts";
import type { RecordStore } from "./record-store.ts";

/**
 * The source side of a database copy (template instantiation or clone), over a DatabaseDO's
 * documents. The copy's own DatabaseDO reads the source page by page, so a copy of any size
 * moves in bounded RPCs. Documents are read decoded (whether or not the source encrypts its
 * data); the copy writes them through its own write path, encoded as it encodes data.
 */

/** A page holds at most this many documents… */
const COPY_PAGE_RECORDS = 500;
/** …and stops once its documents' JSON passes this size (one document is at most 1 MiB). */
const COPY_PAGE_BYTES = 4 * 1024 * 1024;
/** Documents decoded at a time while checking a template. */
const CHECK_PAGE_RECORDS = 100;

const utf8 = new TextEncoder();

/**
 * Refuse to copy `databaseId` as a template unless it is small and self-contained: it travels to
 * other organizations, where its `$dbRef`s to other databases and its sealed `$identity` values
 * (bound to this database) would mean nothing.
 */
export function assertTemplateCopyable(records: RecordStore, databaseId: string): void {
  const count = records.countSync();
  if (count > MAX_TEMPLATE_RECORDS) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Templates hold at most ${MAX_TEMPLATE_RECORDS} documents; this database has ${count}.`,
      { hint: "Clone the database within your organization instead (database_manage({ action: 'clone' })): clones have no size cap." },
    );
  }
  let bytes = 0;
  let withIdentity: string | null = null;
  let foreignRef: { path: string; targetDatabaseId: string } | null = null;
  for (let after = ""; ; ) {
    const page = records.pageSync(after, CHECK_PAGE_RECORDS);
    if (page.length === 0) break;
    for (const { record, json } of page) {
      bytes += utf8.encode(json).byteLength;
      if (withIdentity === null && json.includes('"$identity"')) withIdentity = record.path;
      if (foreignRef === null && json.includes('"$dbRef"')) {
        const foreign = extractDbRefs(record.data).find((ref) => ref.targetDatabaseId !== databaseId);
        if (foreign) foreignRef = { path: record.path, targetDatabaseId: foreign.targetDatabaseId };
      }
    }
    after = page.at(-1)!.record.path;
  }
  if (bytes > MAX_TEMPLATE_DATA_BYTES) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Template documents may total at most ${MAX_TEMPLATE_DATA_BYTES / (1024 * 1024)} MiB of JSON; this database has ${(bytes / (1024 * 1024)).toFixed(1)} MiB.`,
      { hint: "Move large values into files ($asset): they are copied object by object, outside the documents." },
    );
  }
  if (withIdentity) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Templates cannot contain $identity values (found in '${withIdentity}'): they are sealed to the database that minted them.`,
    );
  }
  if (foreignRef) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Templates cannot reference other databases ('${foreignRef.path}' references '${foreignRef.targetDatabaseId}').`,
      { hint: "Copies live in other organizations, where those databases don't exist. Remove the $dbRef or point it at this database." },
    );
  }
}

/**
 * The documents after `cursor` (a document path; `null` = from the start), in path order, ready to
 * copy: secrets stripped (they are sealed to this database and never leave it) and `$identity`
 * values cleared, with the committed files they reference (and the keys to read their objects).
 */
export async function readCopyPage(
  records: RecordStore,
  assets: CopyAssetSource,
  cursor: string | null,
): Promise<DatabaseCopyPage> {
  const rows = records.pageSync(cursor ?? "", COPY_PAGE_RECORDS);

  const page: DatabaseCopyPage["records"] = [];
  let bytes = 0;
  let clearedIdentities = 0;
  for (const { record, json } of rows) {
    if (page.length > 0 && bytes >= COPY_PAGE_BYTES) break;
    bytes += json.length;
    const { data, cleared } = clearIdentityValues(stripSecrets(record.data));
    clearedIdentities += cleared;
    page.push({ collection: record.collection, id: record.id, data });
  }

  const morePages = page.length < rows.length || rows.length === COPY_PAGE_RECORDS;
  return {
    records: page,
    assets: await readReferencedAssets(assets, page),
    clearedIdentities,
    nextCursor: morePages ? rows[page.length - 1]!.record.path : null,
  };
}

/** Where a copy's files come from: the source's file rows, and how to read their objects. */
export interface CopyAssetSource {
  sql: SqlStorage;
  filenames: ColumnCodec;
  objects: Pick<DatabaseObjects, "ref">;
}

async function readReferencedAssets(assets: CopyAssetSource, records: DatabaseCopyPage["records"]): Promise<DatabaseCopyAsset[]> {
  const ids = [...new Set(records.flatMap((r) => extractAssetIds(r.data)))];
  if (ids.length === 0) return [];
  const rows = assets.sql
    .exec<{
      id: string;
      object_key: string;
      object_key_id: string | null;
      filename: SqlStorageValue;
      mime_type: string;
      size_bytes: number;
      sha256: string | null;
    }>(
      `SELECT id, object_key, object_key_id, filename, mime_type, size_bytes, sha256 FROM _assets
       WHERE status IN ('committed', 'staged_verified') AND id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    )
    .toArray();
  return Promise.all(
    rows.map(async (a) => ({
      id: a.id,
      object: await assets.objects.ref(a),
      filename: assets.filenames.decodeText(a.id, a.filename) ?? "",
      mimeType: a.mime_type,
      sizeBytes: Number(a.size_bytes),
      sha256: a.sha256,
    })),
  );
}
