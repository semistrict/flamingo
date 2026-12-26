import { toFlamingoError, type StoredObjectRef } from "@flamingo/protocol";
import type { DbMeta, StorageQuotaReservation } from "./database-lifecycle.ts";
import type { DatabaseObjects, NewObject } from "./database-objects.ts";

/** Contents the Durable Object itself reads stay in SQLite up to this size, where that takes no request. */
export const INLINE_CONTENT_MAX_BYTES = 64 * 1024;
/** As many requests as the runtime sends at once. */
const CONCURRENT_UPLOADS = 6;
const DELETE_BATCH = 1000;

/**
 * The columns that say where a content is: in the row itself, in object storage under a key of its
 * own, or in both once a small one is served to visitors.
 */
export type StoredContentRow = {
  /** At runtime a `Uint8Array` in the emulator, whose SQLite returns blobs as views. */
  inline_body: ArrayBuffer | null;
  object_key: string | null;
  object_key_id: string | null;
};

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
  /** Contents of up to so many bytes are kept in SQLite; without it, none is. */
  inlineMaxBytes?: number;
  /** The object's name within the site, for a content that is not. */
  objectName(item: T): string;
  /** Insert the content's row; `false` when there is one already. */
  insertSync(item: T, stored: StoredContentRow, nowIso: string): boolean;
  /** Runs first in the transaction that inserts the rows, and stops it by throwing. */
  assertSync?(): void;
  /** Count the bytes, but store them even when the organization's quota is used up. */
  ignoreQuota?: boolean;
}

/** A stored content that is to be in object storage. */
export interface ServedContent {
  /** The object's name within the site. */
  objectName: string;
  /** The content's row as it is now. */
  rowSync(): StoredContentRow | null;
  /** Record its object; `false` when the row is gone, or has one by now. */
  recordObjectSync(objectKey: string, keyId: string): boolean;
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
      const { inlineMaxBytes } = options;
      const large = items.filter(({ content }) => inlineMaxBytes === undefined || content.byteLength > inlineMaxBytes);
      await this.#upload(large, options, uploaded);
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

  /**
   * The object that holds a content, for the Worker to serve it from. One that is only in SQLite is
   * put into object storage first, and stays in SQLite as well. `null` when there is no such content.
   */
  async object(content: ServedContent): Promise<StoredObjectRef | null> {
    const row = content.rowSync();
    if (row?.inline_body && row.object_key === null) {
      const { ref, keyId } = await this.#put(content.objectName, new Uint8Array(row.inline_body));
      if (content.recordObjectSync(ref.objectKey, keyId)) return ref;
      await this.#discard([ref.objectKey]);
    }
    const current = content.rowSync();
    return current && current.object_key !== null
      ? this.#deps.objects.ref({ object_key: current.object_key, object_key_id: current.object_key_id })
      : null;
  }

  /** The content of `row`; `null` when it, or its object, is gone. */
  async read(row: StoredContentRow): Promise<Uint8Array<ArrayBuffer> | null> {
    if (row.inline_body !== null) return new Uint8Array(row.inline_body);
    if (row.object_key === null) return null;
    const { objects } = this.#deps;
    const stored = await objects.store.get(
      await objects.ref({ object_key: row.object_key, object_key_id: row.object_key_id }),
    );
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

  async #upload<T extends { content: Uint8Array }>(
    items: readonly T[],
    options: StoreContentsOptions<T>,
    uploaded: Map<T, { objectKey: string; keyId: string }>,
  ): Promise<void> {
    for (let i = 0; i < items.length; i += CONCURRENT_UPLOADS) {
      const uploads = items.slice(i, i + CONCURRENT_UPLOADS).map(async (item) => {
        const { ref, keyId } = await this.#put(options.objectName(item), item.content);
        uploaded.set(item, { objectKey: ref.objectKey, keyId });
      });
      // All of them, so that none still arrives after a failure had the others deleted.
      for (const result of await Promise.allSettled(uploads)) {
        if (result.status === "rejected") throw result.reason;
      }
    }
  }

  async #put(objectName: string, content: Uint8Array): Promise<NewObject> {
    const { objects } = this.#deps;
    const target = await objects.newContent(objectName);
    await objects.store.put(target.ref, content, {
      contentType: "application/octet-stream",
      sizeBytes: content.byteLength,
    });
    return target;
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
