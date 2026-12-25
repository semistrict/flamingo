import { FlamingoError, parseDocumentPath, type TransactionRead } from "@flamingo/protocol";
import type { DatabaseWritesDependencies } from "./types.ts";

/**
 * Every document a transaction read is as it was, or `VERSION_CONFLICT` with `details.staleRead`,
 * by which the transaction (`code/transaction.js`) knows to start over.
 */
export function assertReadsHoldSync(deps: Pick<DatabaseWritesDependencies, "getRecordSync">, reads: TransactionRead[] = []): void {
  for (const { path, version, createdAt } of reads) {
    const { documentPath } = parseDocumentPath(path);
    const current = deps.getRecordSync(documentPath);
    if ((current?.version ?? null) === version && (current?.createdAt ?? null) === createdAt) continue;
    throw new FlamingoError("VERSION_CONFLICT", `'${documentPath}' changed after the transaction read it.`, {
      details: { staleRead: documentPath, expectedVersion: version, actualVersion: current?.version ?? null },
      hint: "Other writers kept changing it, attempt after attempt. Read less in the transaction, or spread what everyone writes over more documents.",
    });
  }
}
