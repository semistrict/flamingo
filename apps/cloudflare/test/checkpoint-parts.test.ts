import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CHECKPOINT_PART_BYTES } from "../src/dos/checkpoint-parts.ts";
import { setupOrg } from "./encryption-helpers.ts";

/** A document of about 900 KB, with multibyte characters so that parts split inside them. */
const bigDocument = (i: number) => ({ i, text: `${"é✓".repeat(i + 1)}${String.fromCharCode(0x41 + i).repeat(900_000)}✓` });

describe("checkpoints", () => {
  it("snapshot a database larger than one SQLite value, sealed in parts, and restore it where no point-in-time history exists", async () => {
    const org = await setupOrg("big-checkpoint");
    const { dbStub } = await org.createDatabase("big");
    for (let i = 0; i < 3; i++) await dbStub.createRecord(org.owner, "docs", bigDocument(i), { id: `d${i}` });

    // Over 2.7 MB of documents: more than SQLite stores in one value (it refused this before).
    const checkpoint = await dbStub.createCheckpoint(org.owner, "big");
    const parts = await runInDurableObject(dbStub, (_instance, state) =>
      state.storage.sql
        .exec<{ part: number; kind: string; bytes: number }>(
          "SELECT part, typeof(data) AS kind, length(data) AS bytes FROM _checkpoint_parts WHERE checkpoint_id = ? ORDER BY part",
          checkpoint.checkpointId,
        )
        .toArray(),
    );
    expect(parts.map((p) => p.part)).toEqual([0, 1, 2]);
    for (const p of parts) {
      // Sealed (an envelope BLOB, never plaintext), each well under SQLite's limit.
      expect(p.kind).toBe("blob");
      expect(p.bytes).toBeLessThanOrEqual(CHECKPOINT_PART_BYTES + 256);
    }

    await dbStub.deleteRecord(org.owner, "docs/d1");
    await dbStub.createRecord(org.owner, "docs", { added: true }, { id: "later" });

    // Where the platform keeps no point-in-time history, the rollback restores the snapshot.
    await runInDurableObject(dbStub, (_instance, state) => {
      state.storage.onNextSessionRestoreBookmark = async () => {
        throw new Error("point-in-time recovery is not available in this environment");
      };
    });
    const result = await dbStub.rollbackToCheckpoint(org.owner, checkpoint.checkpointId);
    expect(result).toMatchObject({ restored: true, checkpointId: checkpoint.checkpointId });
    for (let i = 0; i < 3; i++) expect(await dbStub.getRecord(org.owner, `docs/d${i}`)).toMatchObject({ data: bigDocument(i) });
    expect(await dbStub.getRecord(org.owner, "docs/later")).toBeNull();
  });
});
