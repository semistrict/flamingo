import type { MetaAccess } from "./database-key-material.ts";
import type { RecordStore, StoredRecord } from "./record-store.ts";

/**
 * Whether a database's index entries (scalar, full-text, vector) can be used, and rebuilding
 * them when they cannot.
 *
 * Entries are current when `_meta.index_format` equals the format the database expects (its
 * index format version, and for a database that encrypts its data, keyed hashes under its current
 * data key) and the full-text entries were built for the full-text settings in force
 * (`_meta.fulltext_index`). New field settings or a new format make them stale
 * ({@link markStaleSync}); no query uses stale entries. A database that starts encrypting its
 * data makes its scalar and vector entries stale but can keep its full-text entries usable
 * ({@link markValuesStaleSync}). A rebuild goes through the records in path order, a bounded batch
 * per transaction, behind a durable cursor (`_meta.index_rebuild`), so a large database never
 * needs one transaction over everything, and the entries are marked current only when a full pass
 * has completed. A write during the rebuild indexes its own record in the expected format, so it
 * is right whichever side of the cursor it lands on.
 */

const META = {
  format: "index_format",
  /** The full-text settings (see `expectedFullText`) the full-text entries hold every document's entries for. */
  fullText: "fulltext_index",
  /** While rebuilding: the format being built and the last record path rebuilt (JSON {@link Cursor}). */
  cursor: "index_rebuild",
} as const;

interface Cursor {
  target: string;
  after: string;
}

/** Records re-indexed per batch (each is decoded, and its entries rewritten). */
export const INDEX_REBUILD_BATCH_RECORDS = 250;
const PAGE = 50;

export class IndexRebuild {
  readonly #meta: MetaAccess;
  readonly #transactionSync: <T>(fn: () => T) => T;
  readonly #records: RecordStore;
  readonly #expectedFormat: () => string;
  readonly #expectedFullText: () => string;
  readonly #reindexRecordSync: (stored: StoredRecord) => void;

  constructor(deps: {
    meta: MetaAccess;
    transactionSync<T>(fn: () => T): T;
    records: RecordStore;
    /** The format entries must have to be used. */
    expectedFormat(): string;
    /** What the full-text entries must have been built for to be used (the active full-text settings). */
    expectedFullText(): string;
    /** Rewrite one record's entries in the expected format. */
    reindexRecordSync(stored: StoredRecord): void;
  }) {
    this.#meta = deps.meta;
    this.#transactionSync = deps.transactionSync;
    this.#records = deps.records;
    this.#expectedFormat = deps.expectedFormat;
    this.#expectedFullText = deps.expectedFullText;
    this.#reindexRecordSync = deps.reindexRecordSync;
  }

  /** Whether queries may use the index entries, all of them. */
  currentSync(): boolean {
    return this.#meta.get(META.format) === this.#expectedFormat() && this.fullTextCurrentSync();
  }

  /** Whether full-text queries may use the full-text entries (the others may be stale). */
  fullTextCurrentSync(): boolean {
    const expected = this.#expectedFullText();
    return this.#fullTextBuiltFor(expected) === expected;
  }

  /**
   * What the full-text entries were built for. Before that was recorded on its own, a completed
   * pass (`format` set) covered them for the settings then in force, which `assumed` names: new
   * settings always made every entry stale, deleting `format`.
   */
  #fullTextBuiltFor(assumed: string): string | null {
    return this.#meta.get(META.fullText) ?? (this.#meta.get(META.format) !== null ? assumed : null);
  }

  /** The entries are current (an empty database, or every record was just indexed). */
  markCurrentSync(): void {
    this.#meta.set(META.format, this.#expectedFormat());
    this.#meta.set(META.fullText, this.#expectedFullText());
    this.#meta.delete(META.cursor);
  }

  /** The entries no longer match (new field settings, a restore): rebuild from the start. */
  markStaleSync(): void {
    this.#meta.delete(META.format);
    this.#meta.delete(META.fullText);
    this.#meta.delete(META.cursor);
  }

  /**
   * The scalar and vector entries no longer match (the database started encrypting its data, and
   * the caller deleted them), while the full-text entries, if they were complete for `was`, now
   * hold exactly what the expected full-text settings need (the caller deleted what those
   * settings no longer index): they stay usable meanwhile. Rebuild from the start.
   */
  markValuesStaleSync(was: string): void {
    const keepFullText = this.#fullTextBuiltFor(was) === was;
    this.markStaleSync();
    if (keepFullText) this.#meta.set(META.fullText, this.#expectedFullText());
  }

  /**
   * Re-index the next batch of records in one transaction. Returns `true` once the entries are
   * current (now, or already).
   */
  rebuildBatchSync(): boolean {
    return this.#transactionSync(() => {
      if (this.currentSync()) {
        this.#meta.delete(META.cursor);
        return true;
      }
      const target = this.#expectedFormat();
      const raw = this.#meta.get(META.cursor);
      const stored = raw ? (JSON.parse(raw) as Cursor) : null;
      // A different target (e.g. a new data key) invalidates what was built so far.
      const cursor: Cursor = stored && stored.target === target ? stored : { target, after: "" };
      for (let done = 0; done < INDEX_REBUILD_BATCH_RECORDS; ) {
        const page = this.#records.pageSync(cursor.after, Math.min(PAGE, INDEX_REBUILD_BATCH_RECORDS - done));
        if (page.length === 0) {
          this.markCurrentSync();
          return true;
        }
        for (const record of page) this.#reindexRecordSync(record);
        cursor.after = page.at(-1)!.record.path;
        done += page.length;
      }
      this.#meta.set(META.cursor, JSON.stringify(cursor));
      return false;
    });
  }
}
