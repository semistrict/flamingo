import path from "node:path";
import { expect, test } from "./support/fixtures.ts";
import { FakeAwsServer } from "./support/fake-aws-server.ts";
import {
  bootstrapOrg,
  createDatabase,
  download,
  errorOf,
  type ExpandedAsset,
  eventually,
  FlamingoCallError,
  orgEncryption,
  pseudoRandomBytes,
  sha256,
  uploadInline,
} from "./support/flamingo.ts";
import { WorkerProcess } from "./support/worker-process.ts";

/**
 * An organization's own AWS KMS key, against a fake STS and KMS served over HTTP (`@flamingo/fake-aws`)
 * that verifies Flamingo's workload identity tokens against the JWKS the Worker publishes, as AWS does.
 * The Worker reaches it through `AWS_ENDPOINT_OVERRIDE`, a binding only the `e2e` build declares.
 *
 * Revocation: a database keeps an unwrapped data key for `KEY_REVALIDATE_MS` (5 minutes) before
 * asking KMS again. Rather than wait, the test restarts the Worker, which drops every key and AWS
 * credential held in memory (as a deployment or eviction does), so the next use asks KMS at once.
 */
test("a customer-managed KMS key wraps new and existing databases, cuts access when revoked, and can be removed", async ({ stateRoot }) => {
  // Two Worker restarts and several rewrap rounds, each through the fake AWS.
  test.setTimeout(180_000);
  const aws = await FakeAwsServer.start();
  const worker = await WorkerProcess.start({
    name: "customer-key",
    stateDir: path.join(stateRoot, "state"),
    logFile: path.join(stateRoot, "worker.log"),
    env: { AWS_ENDPOINT_OVERRIDE: aws.url },
  });
  try {
    const org = await bootstrapOrg(worker.url, "Customer key");
    const db = (id: string) => org.client(id);

    // A database from before the key, with a record and a file.
    const existingId = await createDatabase(org, "before-the-key");
    const fileBytes = pseudoRandomBytes(64 * 1024, 7);
    const assetId = await uploadInline(org, existingId, "doc.bin", "application/octet-stream", fileBytes);
    await db(existingId).collection("docs").create({ title: "kept", file: { $asset: assetId } }, { id: "d1" });

    const { trust } = await orgEncryption(org);
    expect(trust).toEqual({ issuer: worker.url, subject: `org:${org.orgId}`, audience: "sts.amazonaws.com" });
    const { keyArn, roleArn } = await aws.customerKey(org.orgId, trust.issuer);

    // Turning it on verifies the setup (STS with the Worker's token, then KMS) before saving.
    const set = await org.mcp.call<{ provider: string; keyRef: string }>("org_manage", { action: "set_encryption", provider: "aws-kms", keyArn, roleArn });
    expect(set).toMatchObject({ provider: "aws-kms", keyRef: keyArn });
    expect(aws.aws.calls.some((c) => c.operation === "sts:AssumeRoleWithWebIdentity")).toBe(true);

    // The existing database is rewrapped by itself.
    await eventually("the existing database to be rewrapped", async () => {
      const state = await orgEncryption(org);
      return state.status === "active" && state.rewrap.pending.length === 0 ? state : undefined;
    });
    expect(kmsEncryptsFor(aws, existingId)).toBeGreaterThan(0);

    // A new database's data key is wrapped by the customer key.
    const newId = await createDatabase(org, "after-the-key");
    expect(kmsEncryptsFor(aws, newId)).toBeGreaterThan(0);
    await db(newId).collection("docs").create({ title: "new" }, { id: "n1" });

    // Everything still reads.
    expect((await db(existingId).collection("docs").get("d1"))?.data.title).toBe("kept");
    const file = (await db(existingId).collection("docs").get("d1"))!.data.file as ExpandedAsset;
    expect(sha256((await download(file.url)).bytes)).toBe(sha256(fileBytes));

    // Revoke access, and drop what the Worker holds in memory.
    aws.setKeyState(keyArn, "access-revoked");
    await worker.restart();

    const denied = await expectKeyDenied(() => db(existingId).collection("docs").get("d1"));
    expect(denied.details).toMatchObject({ provider: "aws-kms", keyRef: keyArn });
    await expectKeyDenied(() => db(newId).collection("docs").create({ title: "refused" }, { id: "n2" }));
    const refusedDownload = await fetch(file.url);
    expect(refusedDownload.ok).toBe(false);
    expect((await errorOf(refusedDownload)).code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");

    // Access returns: so does service, with nothing lost.
    aws.setKeyState(keyArn, "enabled");
    await eventually("reads to work again", async () => (await db(existingId).collection("docs").get("d1"))?.data.title as string | undefined);
    await db(newId).collection("docs").create({ title: "after restore" }, { id: "n3" });
    expect(sha256((await download(file.url)).bytes)).toBe(sha256(fileBytes));

    // Back to the platform key: every database is rewrapped by it.
    const removed = await org.mcp.call<{ provider: string }>("org_manage", { action: "remove_encryption" });
    expect(removed.provider).toBe("platform");
    await eventually("every database to be rewrapped by the platform key", async () => {
      const state = await orgEncryption(org);
      return state.provider === "platform" && state.status === "active" && state.rewrap.pending.length === 0 ? state : undefined;
    });

    // The customer key is no longer needed: with it disabled and nothing cached, both databases serve.
    aws.setKeyState(keyArn, "disabled");
    await worker.restart();
    expect((await db(existingId).collection("docs").get("d1"))?.data.title).toBe("kept");
    expect((await db(newId).collection("docs").get("n3"))?.data.title).toBe("after restore");
    expect(sha256((await download(file.url)).bytes)).toBe(sha256(fileBytes));
  } finally {
    await worker.stop();
    await aws.stop();
  }
});

/** KMS `Encrypt` calls (wrapping a data key) for `databaseId`. */
function kmsEncryptsFor(aws: FakeAwsServer, databaseId: string): number {
  return aws.aws.calls.filter((c) => c.operation === "kms:Encrypt" && c.encryptionContext?.["flamingo:database"] === databaseId).length;
}

async function expectKeyDenied(call: () => Promise<unknown>): Promise<FlamingoCallError> {
  try {
    await call();
  } catch (err) {
    const code = (err as { code?: string }).code;
    expect(code).toBe("ENCRYPTION_KEY_ACCESS_DENIED");
    return err instanceof FlamingoCallError ? err : new FlamingoCallError({ code: code!, message: String(err), details: (err as { details?: unknown }).details });
  }
  throw new Error("Expected ENCRYPTION_KEY_ACCESS_DENIED, but the call succeeded.");
}

