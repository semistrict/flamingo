import {
  FlamingoError,
  MAX_TEMPLATE_DATA_BYTES,
  MAX_TEMPLATE_RECORDS,
  type DatabaseCopyAsset,
  type DatabaseCopyPage,
} from "@flamingo/protocol";
import { clearIdentityValues, extractAssetIds, extractDbRefs, stripSecrets } from "@flamingo/core";

/**
 * The source side of a database copy (template instantiation or clone), over a DatabaseDO's
 * SQLite storage. The copy's own DatabaseDO reads the source page by page, so a copy of any size
 * moves in bounded RPCs.
 */

/** A page holds at most this many documents… */
const COPY_PAGE_RECORDS = 500;
/** …and stops once its documents' JSON passes this size (one document is at most 1 MiB). */
const COPY_PAGE_BYTES = 4 * 1024 * 1024;

/**
 * Refuse to copy `databaseId` as a template unless it is small and self-contained: it travels to
 * other organizations, where its `$dbRef`s to other databases and its sealed `$identity` values
 * (bound to this database) would mean nothing.
 */
export function assertTemplateCopyable(sql: SqlStorage, databaseId: string): void {
  const size = sql
    .exec<{ n: number; bytes: number | null }>(
      "SELECT COUNT(*) AS n, SUM(LENGTH(CAST(data_json AS BLOB))) AS bytes FROM _records",
    )
    .toArray()[0]!;
  if (size.n > MAX_TEMPLATE_RECORDS) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Templates hold at most ${MAX_TEMPLATE_RECORDS} documents; this database has ${size.n}.`,
      { hint: "Clone the database within your organization instead (database_clone): clones have no size cap." },
    );
  }
  if ((size.bytes ?? 0) > MAX_TEMPLATE_DATA_BYTES) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Template documents may total at most ${MAX_TEMPLATE_DATA_BYTES / (1024 * 1024)} MiB of JSON; this database has ${((size.bytes ?? 0) / (1024 * 1024)).toFixed(1)} MiB.`,
      { hint: "Move large values into files ($asset): they are copied object by object, outside the documents." },
    );
  }
  const withIdentity = sql
    .exec<{ path: string }>(`SELECT path FROM _records WHERE instr(data_json, '"$identity"') > 0 LIMIT 1`)
    .toArray()[0];
  if (withIdentity) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Templates cannot contain $identity values (found in '${withIdentity.path}'): they are sealed to the database that minted them.`,
    );
  }
  const withDbRefs = sql
    .exec<{ path: string; data_json: string }>(`SELECT path, data_json FROM _records WHERE instr(data_json, '"$dbRef"') > 0`)
    .toArray();
  for (const row of withDbRefs) {
    const foreign = extractDbRefs(JSON.parse(row.data_json)).find((ref) => ref.targetDatabaseId !== databaseId);
    if (foreign) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Templates cannot reference other databases ('${row.path}' references '${foreign.targetDatabaseId}').`,
        { hint: "Copies live in other organizations, where those databases don't exist. Remove the $dbRef or point it at this database." },
      );
    }
  }
}

/**
 * The documents after `cursor` (a document path; `null` = from the start), in path order, ready to
 * copy: secrets stripped (they are sealed to this database and never leave it) and `$identity`
 * values cleared, with the committed files they reference.
 */
export function readCopyPage(sql: SqlStorage, cursor: string | null): DatabaseCopyPage {
  const rows = sql
    .exec<{ collection_path: string; id: string; path: string; data_json: string }>(
      "SELECT collection_path, id, path, data_json FROM _records WHERE path > ? ORDER BY path ASC LIMIT ?",
      cursor ?? "",
      COPY_PAGE_RECORDS,
    )
    .toArray();

  const records: DatabaseCopyPage["records"] = [];
  let bytes = 0;
  let clearedIdentities = 0;
  for (const row of rows) {
    if (records.length > 0 && bytes >= COPY_PAGE_BYTES) break;
    bytes += row.data_json.length;
    const { data, cleared } = clearIdentityValues(stripSecrets(JSON.parse(row.data_json) as Record<string, unknown>));
    clearedIdentities += cleared;
    records.push({ collection: row.collection_path, id: row.id, data });
  }

  const morePages = records.length < rows.length || rows.length === COPY_PAGE_RECORDS;
  return {
    records,
    assets: readReferencedAssets(sql, records),
    clearedIdentities,
    nextCursor: morePages ? rows[records.length - 1]!.path : null,
  };
}

function readReferencedAssets(sql: SqlStorage, records: DatabaseCopyPage["records"]): DatabaseCopyAsset[] {
  const ids = [...new Set(records.flatMap((r) => extractAssetIds(r.data)))];
  if (ids.length === 0) return [];
  return sql
    .exec<{ id: string; object_key: string; filename: string; mime_type: string; size_bytes: number; sha256: string | null }>(
      `SELECT id, object_key, filename, mime_type, size_bytes, sha256 FROM _assets
       WHERE status IN ('committed', 'staged_verified') AND id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    )
    .toArray()
    .map((a) => ({
      id: a.id,
      objectKey: a.object_key,
      filename: a.filename,
      mimeType: a.mime_type,
      sizeBytes: Number(a.size_bytes),
      sha256: a.sha256,
    }));
}
