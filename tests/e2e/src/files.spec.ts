import { Asset } from "@flamingo/client";
import { expect, test } from "./support/fixtures.ts";
import {
  bootstrapOrg,
  createDatabase,
  download,
  errorOf,
  type ExpandedAsset,
  type Org,
  pseudoRandomBytes,
  sha256,
  uploadIntent,
} from "./support/flamingo.ts";

/** The part size of multipart uploads (32 MiB; `UPLOAD_PART_BYTES`): files above it upload in parts. */
const PART_BYTES = 32 * 1024 * 1024;
/** A file that really needs two parts. */
const LARGE_BYTES = PART_BYTES + 3 * 1024 * 1024;

/** Commit a file to a record and read the record back: the file as its expanded `$asset` value. */
async function commitAndRead(org: Org, databaseId: string, id: string, assetId: string): Promise<ExpandedAsset> {
  await org.mcp.call("records_mutate", {
    siteId: databaseId,
    operations: [{ op: "create", collection: "files", id, data: { name: id, file: { $asset: assetId } } }],
  });
  const record = await org.client(databaseId).collection("files").get(id);
  return record!.data.file as ExpandedAsset;
}

test.describe("files are uploaded and downloaded through Worker-signed URLs", () => {
  test("an upload intent's single PUT, committed to a record and downloaded whole and by Range", async ({ baseURL }) => {
    const org = await bootstrapOrg(baseURL!, "Files: single PUT");
    const databaseId = await createDatabase(org, "files-single");
    const bytes = pseudoRandomBytes(2 * 1024 * 1024 + 17, 1);

    const intent = await uploadIntent(org, databaseId, "report.bin", "application/octet-stream", bytes.byteLength);
    expect(intent.multipart).toBeUndefined();
    expect(new URL(intent.uploadUrl!).origin).toBe(new URL(baseURL!).origin);
    const put = await fetch(intent.uploadUrl!, { method: "PUT", headers: intent.uploadHeaders, body: bytes });
    if (!put.ok) throw await errorOf(put);
    // The URL stores the file once.
    const again = await fetch(intent.uploadUrl!, { method: "PUT", headers: intent.uploadHeaders, body: bytes });
    expect(again.ok).toBe(false);

    const file = await commitAndRead(org, databaseId, "report", intent.assetId);
    expect(file).toMatchObject({ $asset: intent.assetId, sizeBytes: bytes.byteLength, mimeType: "application/octet-stream", sha256: sha256(bytes) });
    expect(new URL(file.url).origin).toBe(new URL(baseURL!).origin);

    const whole = await download(file.url);
    expect(sha256(whole.bytes)).toBe(sha256(bytes));
    expect(whole.res.headers.get("cache-control")).toContain("private");

    const ranged = await download(file.url, { headers: { Range: "bytes=1000-1999" } });
    expect(ranged.res.status).toBe(206);
    expect(ranged.res.headers.get("content-range")).toBe(`bytes 1000-1999/${bytes.byteLength}`);
    expect(Buffer.from(ranged.bytes).equals(Buffer.from(bytes.subarray(1000, 2000)))).toBe(true);

    const etag = whole.res.headers.get("etag");
    expect(etag).toBeTruthy();
    const notModified = await fetch(file.url, { headers: { "If-None-Match": etag! } });
    expect(notModified.status).toBe(304);
  });

  test("a multipart upload larger than one part, and an aborted one", async ({ baseURL }) => {
    // Sends 35 MiB through the local Worker and downloads it again.
    test.setTimeout(180_000);
    const org = await bootstrapOrg(baseURL!, "Files: multipart");
    const databaseId = await createDatabase(org, "files-multipart");
    const bytes = pseudoRandomBytes(LARGE_BYTES, 2);

    const intent = await uploadIntent(org, databaseId, "large.bin", "application/octet-stream", bytes.byteLength);
    expect(intent.uploadUrl).toBeUndefined();
    const multipart = intent.multipart!;
    expect(multipart.partSizeBytes).toBe(PART_BYTES);
    expect(multipart.parts.map((p) => p.sizeBytes)).toEqual([PART_BYTES, LARGE_BYTES - PART_BYTES]);

    // Parts in reverse order, to show order does not matter.
    for (const part of [...multipart.parts].reverse()) {
      const start = (part.partNumber - 1) * multipart.partSizeBytes;
      const res = await fetch(part.url, { method: "PUT", headers: part.headers, body: bytes.subarray(start, start + part.sizeBytes) });
      if (!res.ok) throw await errorOf(res);
    }
    const completed = await fetch(multipart.complete.url, { method: multipart.complete.method });
    if (!completed.ok) throw await errorOf(completed);
    // Completed: nothing can change the file any more.
    const late = await fetch(multipart.complete.url, { method: multipart.complete.method });
    expect((await errorOf(late)).code).toBe("NOT_FOUND");

    const file = await commitAndRead(org, databaseId, "large", intent.assetId);
    expect(file).toMatchObject({ $asset: intent.assetId, sizeBytes: LARGE_BYTES, sha256: null });
    const downloaded = await download(file.url);
    expect(downloaded.bytes.byteLength).toBe(LARGE_BYTES);
    expect(sha256(downloaded.bytes)).toBe(sha256(bytes));
    // A range across the part boundary.
    const across = await download(file.url, { headers: { Range: `bytes=${PART_BYTES - 10}-${PART_BYTES + 9}` } });
    expect(Buffer.from(across.bytes).equals(Buffer.from(bytes.subarray(PART_BYTES - 10, PART_BYTES + 10)))).toBe(true);

    // A second upload, given up after one part: its URLs stop working, and it cannot be committed.
    const second = await uploadIntent(org, databaseId, "abandoned.bin", "application/octet-stream", bytes.byteLength);
    const first = second.multipart!.parts[0]!;
    const sent = await fetch(first.url, { method: "PUT", headers: first.headers, body: bytes.subarray(0, first.sizeBytes) });
    if (!sent.ok) throw await errorOf(sent);
    const aborted = await fetch(second.multipart!.abort.url, { method: second.multipart!.abort.method });
    if (!aborted.ok) throw await errorOf(aborted);
    const afterAbort = await fetch(second.multipart!.complete.url, { method: "POST" });
    expect((await errorOf(afterAbort)).code).toBe("NOT_FOUND");
    const commit = await org.mcp.fails("records_mutate", {
      siteId: databaseId,
      operations: [{ op: "create", collection: "files", id: "abandoned", data: { file: { $asset: second.assetId } } }],
    });
    expect(commit.code).toMatch(/ASSET_NOT_UPLOADED|NOT_FOUND/);
  });

  test("@flamingo/client uploads a large file in parts against the real Worker", async ({ baseURL }) => {
    // Sends 35 MiB through the client SDK's multipart upload and downloads it again.
    test.setTimeout(180_000);
    const org = await bootstrapOrg(baseURL!, "Files: client SDK");
    const databaseId = await createDatabase(org, "files-sdk");
    const bytes = pseudoRandomBytes(LARGE_BYTES, 3);
    const db = org.client(databaseId);

    const created = await db.collection("files").create(
      { name: "from-sdk", file: Asset.fromBlob(new Blob([bytes]), "sdk.bin", "application/octet-stream") },
      { id: "from-sdk" },
    );
    expect(created.id).toBe("from-sdk");

    const read = await db.collection("files").get("from-sdk");
    const file = read!.data.file as ExpandedAsset;
    expect(file.sizeBytes).toBe(LARGE_BYTES);
    const downloaded = await download(file.url);
    expect(sha256(downloaded.bytes)).toBe(sha256(bytes));
  });
});
