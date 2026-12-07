import { runInDurableObject } from "cloudflare:test";
import { env } from "./env.ts";
import { extractIndexEntries, INDEX_FORMAT_VERSION, indexedFieldsFor, type PreparedRulesBundle } from "@flamingo/core";
import { doNames, type DatabaseRulesBundle, type StoredObjectRef } from "@flamingo/protocol";
import { ENCRYPTED_TABLES, ENCRYPTED_VECTORS, type DataCodec } from "../src/dos/data-codec.ts";
import type { CheckpointParts } from "../src/dos/checkpoint-parts.ts";
import type { AssetObjectRow, DatabaseObjects } from "../src/dos/database-objects.ts";
import type { DatabaseKeyring } from "../src/dos/database-keyring.ts";
import type { RecordStore } from "../src/dos/record-store.ts";
import { constructAgain, type DbStub } from "./encryption-helpers.ts";

/**
 * Databases as the version before every database encrypted its data left them: a test populates
 * a database through the normal API (which stores everything encrypted), then {@link storeAsLegacy}
 * rewrites its storage into the plaintext form that version wrote, and {@link wakeUnderNewCode}
 * constructs the database again over that storage, as the first wake after a deploy does.
 *
 * The plaintext form: every content column as TEXT, vectors as raw Float32 BLOBs, equality index
 * entries holding plain values, full-text entries without the `unencrypted: true` marker (each
 * indexed in plaintext all the same), every object in R2 under its plain name without a customer
 * key (an open multipart upload too), the site preview likewise, checkpoints recording nothing
 * about encryption (each snapshot one plaintext value), and no `data_encryption` flag.
 */

type Internals = {
  codec: DataCodec;
  keyring: DatabaseKeyring;
  records: RecordStore;
  objects: DatabaseObjects;
  checkpointParts: CheckpointParts;
  cachedRules: unknown;
  loadRulesSync(): { bundle: PreparedRulesBundle };
};

/** A stored index entry's columns, from the canonical plain key the keyed hash covers (see `canonicalIndexKey`). */
const plainKey = (canonical: string) => JSON.parse(canonical) as [string, number, number | null, string | null];

/** Rewrite a database's storage into what the previous version stored for it (see the module comment). */
export async function storeAsLegacy(dbStub: DbStub): Promise<void> {
  const preview = await runInDurableObject(dbStub, async (instance, state) => {
    const db = instance as unknown as Internals;
    await db.keyring.prepareAll();
    const sql = state.storage.sql;
    const orgId = sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'org_id'").one().v;
    const databaseId = sql.exec<{ v: string }>("SELECT v FROM _meta WHERE k = 'database_id'").one().v;
    const { bundle } = db.loadRulesSync();

    state.storage.transactionSync(() => {
      // Checkpoint snapshots: one plaintext value in `_checkpoints.snapshot_json` (no parts).
      for (const { checkpoint_id } of sql.exec<{ checkpoint_id: string }>("SELECT checkpoint_id FROM _checkpoints").toArray()) {
        const snapshot = db.checkpointParts.readSync(checkpoint_id);
        if (snapshot !== null) sql.exec("UPDATE _checkpoints SET snapshot_json = ? WHERE checkpoint_id = ?", JSON.stringify(snapshot), checkpoint_id);
      }
      sql.exec("DELETE FROM _checkpoint_parts");
      // Content columns: plaintext TEXT.
      for (const { table, rowKey, columns } of ENCRYPTED_TABLES) {
        for (const row of sql.exec<Record<string, SqlStorageValue>>(`SELECT rowid AS _rowid, * FROM ${table}`).toArray()) {
          const key = rowKey.map((c) => row[c] as string | number);
          for (const column of columns) {
            if (!(row[column] instanceof ArrayBuffer)) continue;
            const text = db.codec.column(table, column).decodeText(key, row[column]);
            sql.exec(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`, text, row._rowid!);
          }
        }
      }
      // Vectors: raw Float32 bytes.
      for (const row of sql.exec<{ record_path: string; field: string; dimensions: number; vec_blob: ArrayBuffer }>(
        `SELECT record_path, field, dimensions, vec_blob FROM ${ENCRYPTED_VECTORS.table}`,
      ).toArray()) {
        const vector = db.codec.vectors.decode(row.record_path, row.field, row.vec_blob, row.dimensions);
        sql.exec(`UPDATE ${ENCRYPTED_VECTORS.table} SET vec_blob = ? WHERE record_path = ? AND field = ?`, vector, row.record_path, row.field);
      }
      // Equality index: plain values.
      sql.exec("DELETE FROM _index_entries");
      for (const { record, collectionName } of db.records.pageSync("", 1_000_000)) {
        for (const entry of extractIndexEntries(record.data, indexedFieldsFor(bundle.indexedFields, record.path), (c) => c)) {
          const [field, valType, valNum, valText] = plainKey(entry.valText);
          sql.exec(
            `INSERT INTO _index_entries (collection_path, collection_name, field, val_type, val_num, val_text, record_id, record_path)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            record.collection,
            collectionName,
            field,
            valType,
            valNum,
            valText,
            record.id,
            record.path,
          );
        }
      }
      // Rules: full-text entries without the marker.
      const stored = JSON.parse(sql.exec<{ bundle_json: string }>("SELECT bundle_json FROM _rules WHERE id = 1").one().bundle_json) as DatabaseRulesBundle;
      const fullTextFields = (stored.fullTextFields ?? []).map(({ match, fields }) => ({ match, fields }));
      sql.exec("UPDATE _rules SET bundle_json = ? WHERE id = 1", JSON.stringify({ ...stored, fullTextFields }));
      sql.exec("UPDATE _checkpoints SET encryption_state = NULL");
      sql.exec("DELETE FROM _meta WHERE k IN ('data_encryption', 'data_encryption_migration', 'file_encryption', 'fulltext_markers', 'fulltext_upgrade')");
      sql.exec("INSERT OR REPLACE INTO _meta (k, v) VALUES ('index_format', ?)", String(INDEX_FORMAT_VERSION));
    });
    db.cachedRules = null;

    // Objects: plain names, no customer key.
    const store = db.objects.store;
    const assets = sql
      .exec<AssetObjectRow & { id: string; mime_type: string }>("SELECT id, object_key, object_key_id, mime_type FROM _assets WHERE object_key_id IS NOT NULL")
      .toArray();
    for (const row of assets) {
      const plain = `orgs/${orgId}/dbs/${databaseId}/assets/${row.id}`;
      const read = await store.get(await db.objects.ref(row));
      if (read?.body) await store.put({ objectKey: plain, encryption: null }, read.body, { contentType: row.mime_type, sizeBytes: read.sizeBytes });
      await store.delete([row.object_key]);
      sql.exec("UPDATE _assets SET object_key = ?, object_key_id = NULL WHERE id = ?", plain, row.id);
      // An open multipart upload: begun again under the plain name, without a key (its parts are to be sent again).
      const upload = sql
        .exec<{ storage_upload_id: string | null }>("SELECT storage_upload_id FROM _asset_uploads WHERE asset_id = ? AND state = 'open'", row.id)
        .toArray()[0];
      if (upload?.storage_upload_id) {
        await store.abortMultipartUpload(row.object_key, upload.storage_upload_id);
        const storageUploadId = await store.createMultipartUpload({ objectKey: plain, encryption: null }, { contentType: row.mime_type });
        sql.exec("UPDATE _asset_uploads SET object_key = ?, storage_upload_id = ? WHERE asset_id = ?", plain, storageUploadId, row.id);
        sql.exec("DELETE FROM _asset_upload_parts WHERE asset_id = ?", row.id);
      }
    }

    // The site preview (its record lives in the organization).
    const org = env.ORG_DO.getByName(doNames.org(orgId));
    const state_ = (await org.getDatabaseSitePreviewState(databaseId)) as { sitePreviewKey: string | null; sitePreviewKeyId: string | null } | null;
    if (!state_?.sitePreviewKey || state_.sitePreviewKeyId === null) return null;
    const ref = (await db.objects.storedSitePreview({ objectKey: state_.sitePreviewKey, keyId: state_.sitePreviewKeyId })) as StoredObjectRef;
    const read = await store.get(ref);
    const plain = `site-previews/${orgId}/${databaseId}.png`;
    if (read?.body) await store.put({ objectKey: plain, encryption: null }, read.body, { contentType: "image/png", sizeBytes: read.sizeBytes });
    await store.delete([ref.objectKey]);
    return { orgId, databaseId, objectKey: plain };
  });
  if (preview) {
    await runInDurableObject(env.ORG_DO.getByName(doNames.org(preview.orgId)), (_i, state) =>
      state.storage.sql.exec("UPDATE _databases SET site_preview_key = ?, site_preview_key_id = NULL WHERE id = ?", preview.objectKey, preview.databaseId),
    );
  }
}

/**
 * Construct the database's class again over its storage, as the first wake after a deploy does
 * (the upgrade runs in its constructor), and wait for its setup to finish. Its alarm stays the
 * test's to run (see `holdAlarms`).
 */
export function wakeUnderNewCode(dbStub: DbStub): Promise<void> {
  return runInDurableObject(dbStub, async (instance: object, state) => {
    await constructAgain(instance, state);
    // The object serving the test's calls rereads its rules (the upgrade may have rewritten them).
    (instance as unknown as Internals).cachedRules = null;
  });
}
