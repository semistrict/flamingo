import { toFlamingoError, type StoredObjectRef } from "@flamingo/protocol";
import type { DbMeta, StorageQuotaReservation } from "./database-lifecycle.ts";
import type { DatabaseObjects } from "./database-objects.ts";

/** Larger contents go to object storage; smaller ones stay in SQLite, where reading them takes no request. */
const INLINE_CONTENT_MAX_BYTES = 64 * 1024;
const CONCURRENT_UPLOADS = 4;
const DELETE_BATCH = 1000;

/** The columns that say where a content is: in the row itself, or in object storage under a key of its own. */
export type StoredContentRow = {
  /** At runtime a `Uint8Array` in the emulator, whose SQLite returns blobs as views. */
  inline_body: ArrayBuffer | null;
  object_key: string | null;
  object_key_id: string | null;
};

/** A content as whoever serves it wants it: its bytes, or the object to stream them from. */
export type LocatedContent = { bytes: Uint8Array<ArrayBuffer> } | { object: StoredObjectRef };

export interface StoredContentsDeps {
  transactionSync<T>(fn: () => T): T;
  objects: Pick<DatabaseObjects, "store" | "ref" | "newContent">;
  getMetaOrThrow(): DbMeta;
  reserveStorageQuota(
    dbMeta: Pick<DbMeta, "orgId" | "databaseId">,
    neededBytes: number,
  ): Promise<StorageQuotaReservation>;
  creditStorageQuotaSync(bytes: number): void;
  recordStorageAddedSync(bytes: number): void;
}

export interface StoreContentsOptions<T> {
  /** The object's name within the site, for a content too large to keep in SQLite. */
  objectName(item: T): string;
  /** Insert the content's row; `false` when there is one already. */
  insertSync(item: T, stored: StoredContentRow, nowIso: string): boolean;
  /** Runs first in the transaction that inserts the rows, and stops it by throwing. */
  assertSync?(): void;
  /** Count the bytes, but store them even when the organization's quota is used up. */
  ignoreQuota?: boolean;
}

/**
 * Contents a site keeps: what its Git repository and its builds hold. They count towards the
 * organization's storage once they are stored, and are encrypted in object storage like every object.
 */
export class StoredContents {
  readonly #deps: StoredContentsDeps;

  constructor(deps: StoredContentsDeps) {
    this.#deps = deps;
  }

  /** Store all of `items` or, by throwing, none. Answers how many were not there yet. */
  async storeAll<T extends { content: Uint8Array }>(
    items: readonly T[],
    options: StoreContentsOptions<T>,
  ): Promise<{ stored: number }> {
    if (items.length === 0) return { stored: 0 };
    const deps = this.#deps;
    const totalBytes = items.reduce((total, { content }) => total + content.byteLength, 0);
    const reservation = await this.#reserve(totalBytes, options.ignoreQuota ?? false);
    const uploaded = new Map<T, { objectKey: string; keyId: string }>();
    const unused: string[] = [];
    let stored = 0;
    try {
      await this.#uploadLarge(items, options, uploaded);
      const now = new Date().toISOString();
      deps.transactionSync(() => {
        reservation.assertActiveSync();
        options.assertSync?.();
        let storedBytes = 0;
        for (const item of items) {
          const object = uploaded.get(item);
          const inserted = options.insertSync(
            item,
            {
              inline_body: object ? null : exactBuffer(item.content),
              object_key: object?.objectKey ?? null,
              object_key_id: object?.keyId ?? null,
            },
            now,
          );
          if (inserted) {
            stored += 1;
            storedBytes += item.content.byteLength;
          } else if (object) {
            unused.push(object.objectKey);
          }
        }
        if (storedBytes < reservation.bytes) deps.creditStorageQuotaSync(reservation.bytes - storedBytes);
        if (storedBytes > 0) deps.recordStorageAddedSync(storedBytes);
      });
      reservation.commit();
    } catch (err) {
      reservation.release();
      await this.#discard([...uploaded.values()].map(({ objectKey }) => objectKey));
      throw err;
    }
    await this.#discard(unused);
    return { stored };
  }

  /** Where the content of `row` is; `null` when the row has none. */
  async locate(row: StoredContentRow): Promise<LocatedContent | null> {
    if (row.inline_body !== null) return { bytes: new Uint8Array(row.inline_body) };
    if (row.object_key === null) return null;
    return { object: await this.#deps.objects.ref({ object_key: row.object_key, object_key_id: row.object_key_id }) };
  }

  /** The content of `row`; `null` when it, or its object, is gone. */
  async read(row: StoredContentRow): Promise<Uint8Array<ArrayBuffer> | null> {
    const located = await this.locate(row);
    if (!located) return null;
    if ("bytes" in located) return located.bytes;
    const stored = await this.#deps.objects.store.get(located.object);
    return stored?.body ? new Uint8Array(await new Response(stored.body).arrayBuffer()) : null;
  }

  /** Delete objects at once: the site they belong to is being deleted. */
  async deleteObjects(objectKeys: readonly string[]): Promise<void> {
    for (let i = 0; i < objectKeys.length; i += DELETE_BATCH) {
      await this.#deps.objects.store.delete(objectKeys.slice(i, i + DELETE_BATCH));
    }
  }

  async #reserve(bytes: number, ignoreQuota: boolean): Promise<StorageQuotaReservation> {
    const { getMetaOrThrow, reserveStorageQuota } = this.#deps;
    try {
      return await reserveStorageQuota(getMetaOrThrow(), bytes);
    } catch (err) {
      if (!ignoreQuota || toFlamingoError(err).code !== "QUOTA_EXCEEDED") throw err;
      return reserveStorageQuota(getMetaOrThrow(), 0);
    }
  }

  async #uploadLarge<T extends { content: Uint8Array }>(
    items: readonly T[],
    options: StoreContentsOptions<T>,
    uploaded: Map<T, { objectKey: string; keyId: string }>,
  ): Promise<void> {
    const { objects } = this.#deps;
    const large = items.filter(({ content }) => content.byteLength > INLINE_CONTENT_MAX_BYTES);
    for (let i = 0; i < large.length; i += CONCURRENT_UPLOADS) {
      const uploads = large.slice(i, i + CONCURRENT_UPLOADS).map(async (item) => {
        const target = await objects.newContent(options.objectName(item));
        await objects.store.put(target.ref, item.content, {
          contentType: "application/octet-stream",
          sizeBytes: item.content.byteLength,
        });
        uploaded.set(item, { objectKey: target.ref.objectKey, keyId: target.keyId });
      });
      // All of them, so that none still arrives after a failure had the others deleted.
      for (const result of await Promise.allSettled(uploads)) {
        if (result.status === "rejected") throw result.reason;
      }
    }
  }

  /** Objects nothing refers to; one that stays behind costs its bytes and nothing else. */
  async #discard(objectKeys: readonly string[]): Promise<void> {
    await this.deleteObjects(objectKeys).catch((err: unknown) => {
      console.error("Deleting unused objects failed:", err);
    });
  }
}

function exactBuffer(content: Uint8Array): ArrayBuffer {
  return content.slice().buffer as ArrayBuffer;
}
