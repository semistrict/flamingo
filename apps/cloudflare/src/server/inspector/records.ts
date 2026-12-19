import { z } from "zod";
import { createServerFn } from "@tanstack/react-start";
import {
  isReservedPath,
  MAX_BATCH_OPS,
  parseCollectionPath,
  validateDocumentId,
  type AssetTextEdit,
  type EditRecordAssetResult,
  type ReadRecordAssetResult,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { toInspectorRecordItem, type InspectorRecordItem } from "@/lib/inspector-records.ts";
import { formatErr, parseJsonObject, requireInspectorContext } from "./context.ts";

const csvBatch = z.object({
  databaseId: z.string().min(1),
  collection: z.string().min(1),
  key: z.string().min(1).max(128),
  rows: z.array(z.object({
    id: z.string().optional(),
    data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  })).min(1).max(MAX_BATCH_OPS),
});

export const importInspectorRows = createServerFn({ method: "POST" })
  .validator((input: z.input<typeof csvBatch>) => csvBatch.parse(input))
  .handler(async ({ data }): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const { auth, dbStub } = await requireInspectorContext(data.databaseId);
      if (!auth || !dbStub) return { ok: false, error: "Sign in to import records." };
      const { collectionPath: collection } = parseCollectionPath(data.collection);
      if (isReservedPath(collection)) return { ok: false, error: "Choose a user collection." };
      const operations = data.rows.map((row) => {
        if (row.id !== undefined) validateDocumentId(row.id);
        return { op: "create" as const, collection, ...row };
      });
      await dbStub.batch(auth, operations, { idempotencyKey: data.key });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatErr(err) };
    }
  });

export const createInspectorRecord = createServerFn({ method: "POST" })
  .validator(
    (input: { databaseId: string; collection: string; id?: string; dataJson: string }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; record: InspectorRecordItem } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to create records." };
        }
        const parsed = parseJsonObject(data.dataJson);
        if (!parsed.ok) return parsed;
        const created = (await dbStub.createRecord(
          auth,
          data.collection.trim(),
          parsed.value,
          data.id?.trim() ? { id: data.id.trim() } : undefined,
        )) as unknown as RecordEnvelope;
        return { ok: true, record: toInspectorRecordItem(created) };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const updateInspectorRecord = createServerFn({ method: "POST" })
  .validator(
    (input: { databaseId: string; path: string; dataJson: string; ifVersion?: number }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; record: InspectorRecordItem } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to update records." };
        }
        const parsed = parseJsonObject(data.dataJson);
        if (!parsed.ok) return parsed;
        const updated = (await dbStub.updateRecord(
          auth,
          data.path,
          parsed.value,
          data.ifVersion ? { ifVersion: data.ifVersion } : undefined,
        )) as unknown as RecordEnvelope;
        return { ok: true, record: toInspectorRecordItem(updated) };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const deleteInspectorRecord = createServerFn({ method: "POST" })
  .validator((input: { databaseId: string; path: string }) => input)
  .handler(async ({ data }): Promise<{ ok: true } | { ok: false; error: string }> => {
    try {
      const { auth, dbStub } = await requireInspectorContext(data.databaseId);
      if (!auth || !dbStub) {
        return { ok: false, error: "Sign in with Bouncer to delete records." };
      }
      await dbStub.deleteRecord(auth, data.path);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatErr(err) };
    }
  });

export const readInspectorAssetText = createServerFn({ method: "GET" })
  .validator(
    (input: {
      databaseId: string;
      path: string;
      field: string;
      startLine?: number;
      endLine?: number;
      query?: string;
      caseSensitive?: boolean;
    }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<{ ok: true; asset: ReadRecordAssetResult } | { ok: false; error: string }> => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to inspect text assets." };
        }
        const asset = (await dbStub.readRecordAssetText(auth, {
          path: data.path,
          field: data.field,
          startLine: data.startLine,
          endLine: data.endLine,
          query: data.query,
          caseSensitive: data.caseSensitive,
        })) as unknown as ReadRecordAssetResult;
        return { ok: true, asset };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );

export const editInspectorAsset = createServerFn({ method: "POST" })
  .validator(
    (input: {
      databaseId: string;
      path: string;
      field: string;
      edits: AssetTextEdit[];
      ifVersion?: number;
    }) => input,
  )
  .handler(
    async ({
      data,
    }): Promise<
      | {
          ok: true;
          record: InspectorRecordItem;
          previousAssetId: string;
          assetId: string;
          filename: string;
          mimeType: string;
          sizeBytes: number;
          replacements: number;
        }
      | { ok: false; error: string }
    > => {
      try {
        const { auth, dbStub } = await requireInspectorContext(data.databaseId);
        if (!auth || !dbStub) {
          return { ok: false, error: "Sign in with Bouncer to edit assets." };
        }
        const res = (await dbStub.editRecordAsset(auth, {
          path: data.path,
          field: data.field,
          edits: data.edits,
          ifVersion: data.ifVersion,
        })) as unknown as EditRecordAssetResult;
        return {
          ok: true,
          record: toInspectorRecordItem(res.record),
          previousAssetId: res.previousAssetId,
          assetId: res.assetId,
          filename: res.filename,
          mimeType: res.mimeType,
          sizeBytes: res.sizeBytes,
          replacements: res.replacements,
        };
      } catch (err) {
        return { ok: false, error: formatErr(err) };
      }
    },
  );
