import { describe, expect, it } from "vitest";
import type { RecordEnvelope } from "@flamingo/protocol";
import {
  applyAssetTextEdits,
  applyAtomicPatch,
  AssetPresigner,
  buildAssetFieldUpdatePatch,
  buildAssetObjectKey,
  buildSafeFts5Query,
  classifyLiveEvent,
  computeQueryHash,
  computeVectorScore,
  decodeFloat32Vector,
  encodeFloat32Vector,
  expandAssetsInData,
  extractAssetIds,
  extractDbRefs,
  extractFullTextValue,
  extractIndexEntries,
  extractRefs,
  extractVectorValue,
  generateAes256SealKey,
  generateEd25519Keypair,
  getAssetIdAtField,
  isEditableTextMime,
  matchesSubtreePrefix,
  matchesWhere,
  mintSealedIdentity,
  processDbRefsForWrite,
  processIdentityFieldsForWrite,
  readAssetTextSlice,
  sha256Hex,
  timingSafeEqualStrings,
  verifySealedIdentity,
} from "./index.ts";

const makeRecord = (overrides: Partial<RecordEnvelope> = {}): RecordEnvelope => ({
  id: "rec_1",
  path: "sessions/ses_1/tasks/rec_1",
  collection: "sessions/ses_1/tasks",
  version: 1,
  createdAt: "2026-12-04T20:00:00.000Z",
  updatedAt: "2026-12-04T20:00:00.000Z",
  ownerId: "usr_alice",
  sessionId: "ses_1",
  createdBy: null,
  updatedBy: null,
  data: {
    title: "Write docs",
    status: "open",
    priority: 3,
    tags: ["ai", "docs"],
    secretNote: "internal",
  },
  ...overrides,
});


describe("@flamingo/core", () => {
  it("extracts and expands $asset / $ref markers and applies atomic operators", async () => {
    const doc = {
      title: "Report",
      cover: { $asset: "ast_1" },
      attachments: [{ $asset: "ast_2" }, { $asset: "ast_1" }],
      parent: { $ref: "goals/g1", $onDelete: "cascade" },
      views: 10,
      tags: ["a"],
    };

    expect(extractAssetIds(doc).sort()).toEqual(["ast_1", "ast_2"]);
    expect(extractRefs(doc)).toEqual([
      { fieldPath: "parent", targetPath: "goals/g1", onDelete: "cascade" },
    ]);

    const expanded = await expandAssetsInData(doc, async (id) => ({
      $asset: id,
      url: `https://r2.example.com/${id}`,
      expiresAt: "2026-12-04T21:00:00.000Z",
      sizeBytes: 123,
      mimeType: "image/png",
      sha256: "abc",
    }));
    expect((expanded.cover as { url: string }).url).toBe("https://r2.example.com/ast_1");

    const patched = applyAtomicPatch(
      doc,
      {
        views: { $inc: 5 },
        tags: { $addUnique: ["a", "b"] },
        title: { $unset: true },
        touchedAt: { $serverTimestamp: true },
      },
      "2026-12-04T20:30:00.000Z",
    );
    expect(patched.views).toBe(15);
    expect(patched.tags).toEqual(["a", "b"]);
    expect("title" in patched).toBe(false);
    expect(patched.touchedAt).toEqual({ $ts: "2026-12-04T20:30:00.000Z" });

    const idx = extractIndexEntries({ a: 1, b: "hi", skipMe: "huge" }, ["skipMe"]);
    expect(idx.map((e) => e.field).sort()).toEqual(["a", "b"]);
  });

  it("canonicalizes query hashes and classifies 5-event LiveQuery transitions", () => {
    const h1 = computeQueryHash("tasks", false, {
      status: { $in: ["b", "a"] },
      priority: { $gte: 2 },
    });
    const h2 = computeQueryHash("tasks", false, {
      priority: { $gte: 2 },
      status: { $in: ["a", "b"] },
    });
    expect(h1).toBe(h2);

    const where = { status: { $eq: "open" }, tags: { $contains: "ai" } };
    const open = makeRecord();
    const closed = makeRecord({ data: { ...open.data, status: "done" } });

    expect(matchesWhere(open, where)).toBe(true);
    expect(classifyLiveEvent(null, open, where)).toBe("create");
    expect(classifyLiveEvent(open, open, where)).toBe("update");
    expect(classifyLiveEvent(closed, open, where)).toBe("enter");
    expect(classifyLiveEvent(open, closed, where)).toBe("leave");
    expect(classifyLiveEvent(open, null, where)).toBe("delete");
  });

  it("signs R2 presigned URLs via aws4fetch and computes Web Crypto hashes", async () => {
    const key = buildAssetObjectKey("tnt_1", "db_1", "ast_1");
    expect(key).toBe("tenants/tnt_1/dbs/db_1/assets/ast_1");

    const presigner = new AssetPresigner({
      endpoint: "https://acct.r2.cloudflarestorage.com",
      bucket: "flamingo-assets",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "SECRET_TEST",
    });
    const put = await presigner.presignPut({
      objectKey: key,
      contentType: "image/png",
      contentLength: 1024,
    });
    expect(put.url).toContain("X-Amz-Signature=");
    expect(put.headers["Content-Type"]).toBe("image/png");

    const get = await presigner.presignGet({ objectKey: key });
    expect(get.url).toContain("X-Amz-Signature=");

    expect(await sha256Hex("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(await timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(await timingSafeEqualStrings("abc", "abd")).toBe(false);
  });

  it("seals and verifies Ed25519 + AES-256-GCM $identity fields and blocks forgery or record transplanting", async () => {
    const sealKey = await generateAes256SealKey();
    const sessionKeys = await generateEd25519Keypair();

    const identity = await mintSealedIdentity({
      tenantId: "tnt_1",
      databaseId: "db_1",
      recordPath: "tasks/rec_1",
      fieldPath: "approvedBy",
      sessionId: "ses_1",
      agentId: "agt_1",
      actorId: "agt_1",
      actorType: "agent",
      participants: ["usr_alice"],
      keyId: "ses_1",
      signingPrivateKeyJwk: sessionKeys.privateKeyJwk,
      sealKeyJwk: sealKey,
    });

    // Valid verification on exact recordPath + fieldPath
    const ok = await verifySealedIdentity({
      identity,
      tenantId: "tnt_1",
      databaseId: "db_1",
      recordPath: "tasks/rec_1",
      fieldPath: "approvedBy",
      sealKeyJwk: sealKey,
      resolvePublicKey: (k) => (k === "ses_1" ? sessionKeys.publicKeyJwk : null),
    });
    expect(ok.valid).toBe(true);

    // Tampered readable field -> rejected
    const tampered = { ...identity, agentId: "agt_evil" };
    const tamperedCheck = await verifySealedIdentity({
      identity: tampered,
      tenantId: "tnt_1",
      databaseId: "db_1",
      recordPath: "tasks/rec_1",
      fieldPath: "approvedBy",
      sealKeyJwk: sealKey,
      resolvePublicKey: (k) => (k === "ses_1" ? sessionKeys.publicKeyJwk : null),
    });
    expect(tamperedCheck.valid).toBe(false);

    // Transplanted to another recordPath -> rejected (AAD + Ed25519 binding)
    const transplanted = await verifySealedIdentity({
      identity,
      tenantId: "tnt_1",
      databaseId: "db_1",
      recordPath: "tasks/rec_OTHER",
      fieldPath: "approvedBy",
      sealKeyJwk: sealKey,
      resolvePublicKey: (k) => (k === "ses_1" ? sessionKeys.publicKeyJwk : null),
    });
    expect(transplanted.valid).toBe(false);

    // processIdentityFieldsForWrite rejects forged $identity input
    await expect(
      processIdentityFieldsForWrite(
        { approvedBy: { $identity: "idn_fake", sealed: "v1.aa.bb", sig: "cc", keyId: "ses_1" } },
        {
          mintForField: async () => identity,
          verifyExisting: async () => ({ valid: false, reason: "forged" }),
        },
      ),
    ).rejects.toThrow("Invalid or forged $identity");
  });

  it("enriches, indexes, and queries $dbRef cross-database references", async () => {
    const raw = {
      title: "Project Directory",
      projectDb: { $dbRef: "db_proj1" },
      linkedRecord: { $dbRef: "db_proj1", path: "tasks/rec_1" },
      relatedDbs: [{ $dbRef: "db_proj1" }, { $dbRef: "db_proj2" }],
    };
    const extracted = extractDbRefs(raw);
    expect(extracted.map((r) => r.targetDatabaseId)).toEqual([
      "db_proj1",
      "db_proj1",
      "db_proj1",
      "db_proj2",
    ]);

    const enriched = await processDbRefsForWrite(
      raw,
      async (ref) => ({
        tenantId: "tnt_1",
        databaseId: ref.targetDatabaseId,
        name: ref.targetDatabaseId === "db_proj1" ? "Project Alpha" : "Project Beta",
      }),
      "2026-12-05T03:00:00.000Z",
    );
    expect(enriched.projectDb).toEqual({
      $dbRef: "db_proj1",
      tenantId: "tnt_1",
      name: "Project Alpha",
      linkedAt: "2026-12-05T03:00:00.000Z",
    });
    expect(enriched.linkedRecord).toEqual({
      $dbRef: "db_proj1",
      tenantId: "tnt_1",
      name: "Project Alpha",
      path: "tasks/rec_1",
      linkedAt: "2026-12-05T03:00:00.000Z",
    });

    const entries = extractIndexEntries(enriched);
    expect(entries.some((e) => e.field === "projectDb" && e.valText === "db_proj1")).toBe(true);
    expect(entries.some((e) => e.field === "relatedDbs" && e.valText === "db_proj2")).toBe(true);

    const rec: RecordEnvelope = {
      id: "rec_1",
      path: "directories/rec_1",
      collection: "directories",
      version: 1,
      createdAt: "2026-12-05T03:00:00.000Z",
      updatedAt: "2026-12-05T03:00:00.000Z",
      ownerId: "usr_1",
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      data: enriched,
    };
    expect(matchesWhere(rec, { projectDb: { $eq: "db_proj1" } })).toBe(true);
    expect(matchesWhere(rec, { relatedDbs: { $contains: "db_proj2" } })).toBe(true);
    expect(matchesWhere(rec, { projectDb: { $eq: "db_other" } })).toBe(false);
  });

  it("applies atomic partial find/replace edits and slices text assets safely", () => {
    expect(isEditableTextMime("application/javascript; charset=utf-8")).toBe(true);
    expect(isEditableTextMime("text/html")).toBe(true);
    expect(isEditableTextMime("image/svg+xml")).toBe(true);
    expect(isEditableTextMime("image/png")).toBe(false);

    const src = "const title = 'Old Title';\nconst count = 1;\nconsole.log(title, count);\n";
    const edited = applyAssetTextEdits(src, [
      { target: "'Old Title'", replacement: "'New Title'" },
      { target: "count = 1", replacement: "count = 42" },
    ]);
    expect(edited.replacements).toBe(2);
    expect(edited.content).toContain("'New Title'");
    expect(edited.content).toContain("count = 42");

    // Ambiguous target without replaceAll throws cleanly
    expect(() =>
      applyAssetTextEdits("foo bar foo", [{ target: "foo", replacement: "baz" }]),
    ).toThrow(/matched 2 occurrences/);

    // replaceAll replaces every occurrence
    const allEdited = applyAssetTextEdits("foo bar foo", [
      { target: "foo", replacement: "baz", replaceAll: true },
    ]);
    expect(allEdited.content).toBe("baz bar baz");
    expect(allEdited.replacements).toBe(2);

    // Missing target throws cleanly
    expect(() =>
      applyAssetTextEdits(src, [{ target: "not-present", replacement: "x" }]),
    ).toThrow(/not found/);

    // Slice & search
    const slice = readAssetTextSlice(src, { startLine: 1, endLine: 2, query: "count" });
    expect(slice.totalLines).toBe(4);
    expect(slice.content).toBe("const title = 'Old Title';\nconst count = 1;");
    expect(slice.matches?.length).toBe(2);
    expect(slice.matches?.[0]?.line).toBe(2);

    // Nested field helpers
    expect(getAssetIdAtField({ files: { app: { $asset: "ast_1" } } }, "files.app")).toBe("ast_1");
    expect(
      buildAssetFieldUpdatePatch({ files: { app: { $asset: "ast_1" }, css: { $asset: "ast_2" } } }, "files.app", "ast_3"),
    ).toEqual({ files: { app: { $asset: "ast_3" }, css: { $asset: "ast_2" } } });
  });

  it("supports subtree prefix matching, FTS5 query sanitization, and Float32 vector scoring", () => {
    expect(matchesSubtreePrefix("boards/brd_1", "boards/brd_1")).toBe(true);
    expect(matchesSubtreePrefix("boards/brd_1", "boards/brd_1/threads/t_1")).toBe(true);
    expect(matchesSubtreePrefix("boards/brd_1", "boards/brd_1/threads/t_1/replies/r_1")).toBe(true);
    expect(matchesSubtreePrefix("boards/brd_1", "boards/brd_10/threads/t_1")).toBe(false);
    expect(matchesSubtreePrefix("*", "anything/a/b")).toBe(true);

    expect(computeQueryHash("boards/brd_1", false, undefined, true)).not.toBe(
      computeQueryHash("boards/brd_1", false, undefined, false),
    );

    expect(buildSafeFts5Query(`"token refresh" oauth-2.1 fix*`)).toBe(
      `"token refresh" "oauth" "2" "1" "fix"*`,
    );
    expect(extractFullTextValue({ nested: { tags: ["alpha", "beta"] } }, "nested.tags")).toBe(
      "alpha beta",
    );

    const vec = extractVectorValue({ emb: [1, 0, 0, 0] }, "emb", {
      dimensions: 4,
      metric: "cosine",
    });
    expect(vec).toEqual([1, 0, 0, 0]);
    expect(() =>
      extractVectorValue({ emb: [1, 0] }, "emb", { dimensions: 4, metric: "cosine" }),
    ).toThrow(/expected 4 dimensions/);

    const encoded = encodeFloat32Vector([0.5, -0.25, 1, 0]);
    const decoded = decodeFloat32Vector(encoded);
    expect(decoded.length).toBe(4);
    expect(decoded[0]).toBeCloseTo(0.5, 5);
    expect(decoded[1]).toBeCloseTo(-0.25, 5);

    expect(computeVectorScore([1, 0], [1, 0], "cosine")).toBeCloseTo(1, 5);
    expect(computeVectorScore([1, 0], [0, 1], "cosine")).toBeCloseTo(0, 5);
    expect(computeVectorScore([2, 3], [4, 5], "dot")).toBeCloseTo(23, 5);
    expect(computeVectorScore([0, 0], [3, 4], "l2")).toBeCloseTo(-5, 5);
  });
});
