import { describe, expect, it } from "vitest";
import type { RecordEnvelope } from "@flamingo/protocol";
import {
  applyAssetTextEdits,
  applyAtomicPatch,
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
  nullifyRefsToTarget,
  planIndexLookup,
  processDbRefsForWrite,
  processIdentityFieldsForWrite,
  readAssetTextSlice,
  sha256Hex,
  sortRecords,
  timingSafeEqualStrings,
  verifySealedIdentity,
} from "./index.ts";
import { fromBase64Url, toBase64Url, utf8Bytes } from "./encoding.ts";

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
  it("nullifies only matching references with the nullify policy, including in arrays", () => {
    const target = "goals/g1";
    const clear = { $ref: target, $onDelete: "nullify" };
    const keep = [
      { $ref: target }, { $ref: target, $onDelete: "none" }, { $ref: target, $onDelete: "cascade" },
      { $ref: target, $onDelete: "restrict" }, { $ref: "goals/g2", $onDelete: "nullify" },
    ];
    const data = { clear, nested: { refs: [clear, ...keep, [{ clear, keep }]] } };
    expect(nullifyRefsToTarget(data, target)).toEqual({
      clear: null, nested: { refs: [null, ...keep, [{ clear: null, keep }]] },
    });
    expect(data.nested.refs[0]).toBe(clear);
  });

  it("sorts mixed fields by type and breaks descending ties by ascending full path", () => {
    const records = [
      makeRecord({ id: "a", path: "rooms/b/docs/a", data: { rank: 9 } }),
      makeRecord({ id: "z", path: "rooms/a/docs/z", data: { rank: 9 } }),
      makeRecord({ id: "c", path: "rooms/c/docs/c", data: { rank: "10" } }),
      makeRecord({ id: "d", path: "rooms/d/docs/d", data: { rank: false } }),
      makeRecord({ id: "e", path: "rooms/e/docs/e", data: {} }),
    ];
    expect(sortRecords(records, [{ field: "rank", dir: "desc" }]).map((r) => r.id)).toEqual(["c", "z", "a", "d", "e"]);
  });

  it("rejects invalid filters before scanning any records or short-circuiting a match", () => {
    for (const clause of [{ $unknown: true }, { x: { $unknown: 1 } }, { x: { $in: Array(31).fill(0) } }, { $or: [] }]) {
      const where = { $or: [{}, { $and: [clause] }] };
      const invalid = expect.objectContaining({ code: "INVALID_QUERY" });
      expect(() => planIndexLookup({ kind: "collection", collectionPath: "tasks" }, where, {
        indexedFields: [], vectorFields: [],
      })).toThrow(invalid);
      expect(() => computeQueryHash("tasks", false, where)).toThrow(invalid);
      expect(() => matchesWhere(makeRecord(), where)).toThrow(invalid);
    }
  });

  it("matches literal objects and both negative membership spellings", () => {
    const record = makeRecord({ data: { profile: { name: "Ada" }, n: 2 } });
    expect(matchesWhere(record, { profile: { name: "Ada" } })).toBe(true);
    expect(matchesWhere(record, { profile: { name: "Lin" } })).toBe(false);
    for (const op of ["$nin", "$notIn"]) {
      expect(matchesWhere(record, { n: { [op]: [1] } })).toBe(true);
      expect(matchesWhere(record, { n: { [op]: [1, 2] } })).toBe(false);
    }
  });

  it("keeps matchesWhere equality marker-kind-strict and nanosecond-accurate for $ts (M1)", () => {
    const ms = Date.parse("2026-01-01T00:00:00.000Z");
    const rec = makeRecord({
      data: {
        refField: { $ref: "users/a" },
        dbRefField: { $dbRef: "db_1", orgId: "tnt_1", name: "Main" },
        tsField: { $ts: "2026-01-01T00:00:00.000001Z" },
        badTsField: { $ts: "not-a-date" },
      },
    });
    // Plain strings / numbers must NEVER equal marker objects
    expect(matchesWhere(rec, { refField: "users/a" })).toBe(false);
    expect(matchesWhere(rec, { refField: { $eq: "users/a" } })).toBe(false);
    expect(matchesWhere(rec, { dbRefField: "db_1" })).toBe(false);
    expect(matchesWhere(rec, { tsField: ms })).toBe(false);
    expect(matchesWhere(rec, { badTsField: "not-a-date" })).toBe(false);
    // Cross-marker comparisons must also fail
    expect(matchesWhere(rec, { refField: { $eq: { $dbRef: "users/a" } } })).toBe(false);
    // Same-marker comparisons succeed, with nanosecond precision on $ts
    expect(matchesWhere(rec, { refField: { $eq: { $ref: "users/a" } } })).toBe(true);
    expect(matchesWhere(rec, { dbRefField: { $eq: { $dbRef: "db_1" } } })).toBe(true);
    expect(matchesWhere(rec, { tsField: { $eq: { $ts: "2026-01-01T00:00:00.000Z" } } })).toBe(false);
    expect(matchesWhere(rec, { tsField: { $eq: { $ts: "2026-01-01T00:00:00.000001000Z" } } })).toBe(true);
    expect(matchesWhere(rec, { badTsField: { $eq: { $ts: "not-a-date" } } })).toBe(true);
  });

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
  });

  it("rejects $inc operations that overflow to Infinity or -Infinity", () => {
    const now = "2026-12-04T20:30:00.000Z";
    expect(() => applyAtomicPatch({ n: 1e308 }, { n: { $inc: 1e308 } }, now)).toThrow(
      expect.objectContaining({
        code: "INVALID_QUERY",
        message: expect.stringMatching(/finite/),
      }),
    );
    expect(() => applyAtomicPatch({ n: -1e308 }, { n: { $inc: -1e308 } }, now)).toThrow(
      expect.objectContaining({
        code: "INVALID_QUERY",
        message: expect.stringMatching(/finite/),
      }),
    );
    expect(applyAtomicPatch({ n: 10 }, { n: { $inc: -3 } }, now)).toEqual({ n: 7 });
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

  it("names objects by organization, database, file and data key, and computes Web Crypto hashes", async () => {
    expect(buildAssetObjectKey("tnt_1", "db_1", "ast_1", "dk_1")).toBe("orgs/tnt_1/dbs/db_1/assets/ast_1.dk_1");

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
      orgId: "tnt_1",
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
      orgId: "tnt_1",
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
      orgId: "tnt_1",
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
      orgId: "tnt_1",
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

  it("verifies $identity fields sealed before organizations were renamed from tenants", async () => {
    const sealKey = await generateAes256SealKey();
    const sessionKeys = await generateEd25519Keypair();
    const scope = { orgId: "tnt_1", databaseId: "db_1", recordPath: "tasks/rec_1", fieldPath: "approvedBy" };
    const current = await mintSealedIdentity({
      ...scope,
      sessionId: "ses_1",
      agentId: "agt_1",
      actorId: "agt_1",
      actorType: "agent",
      participants: [],
      keyId: "ses_1",
      signingPrivateKeyJwk: sessionKeys.privateKeyJwk,
      sealKeyJwk: sealKey,
    });

    // Re-seal the same payload as earlier versions wrote it: the org under `tenantId`.
    const aadStr = `${scope.orgId}|${scope.databaseId}|${scope.recordPath}|${scope.fieldPath}`;
    const aesKey = await crypto.subtle.importKey("jwk", sealKey, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    const [, ivText, ctText] = current.sealed.split(".");
    const iv = fromBase64Url(ivText!);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: utf8Bytes(aadStr) },
      aesKey,
      fromBase64Url(ctText!),
    );
    const { orgId, ...rest } = JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, unknown>;
    const legacyCiphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: utf8Bytes(aadStr) },
      aesKey,
      utf8Bytes(JSON.stringify({ ...rest, tenantId: orgId })),
    );
    const sealed = `v1.${ivText}.${toBase64Url(new Uint8Array(legacyCiphertext))}`;
    const signingKey = await crypto.subtle.importKey("jwk", sessionKeys.privateKeyJwk, { name: "Ed25519" }, false, ["sign"]);
    const sig = await crypto.subtle.sign({ name: "Ed25519" }, signingKey, utf8Bytes(`${current.$identity}|${sealed}|${aadStr}`));
    const legacy = { ...current, sealed, sig: toBase64Url(new Uint8Array(sig)) };

    const verified = await verifySealedIdentity({
      identity: legacy,
      ...scope,
      sealKeyJwk: sealKey,
      resolvePublicKey: () => sessionKeys.publicKeyJwk,
    });
    expect(verified).toMatchObject({ valid: true, payload: { orgId: "tnt_1" } });
    expect(
      (await verifySealedIdentity({ identity: legacy, ...scope, orgId: "tnt_2", sealKeyJwk: sealKey, resolvePublicKey: () => sessionKeys.publicKeyJwk })).valid,
    ).toBe(false);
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
        orgId: "tnt_1",
        databaseId: ref.targetDatabaseId,
        name: ref.targetDatabaseId === "db_proj1" ? "Project Alpha" : "Project Beta",
      }),
      "2026-12-05T03:00:00.000Z",
    );
    expect(enriched.projectDb).toEqual({
      $dbRef: "db_proj1",
      orgId: "tnt_1",
      name: "Project Alpha",
      linkedAt: "2026-12-05T03:00:00.000Z",
    });
    expect(enriched.linkedRecord).toEqual({
      $dbRef: "db_proj1",
      orgId: "tnt_1",
      name: "Project Alpha",
      path: "tasks/rec_1",
      linkedAt: "2026-12-05T03:00:00.000Z",
    });

    // `$dbRef`s index by their target id.
    const entries = extractIndexEntries(enriched, ["projectDb", "relatedDbs"]);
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
    expect(matchesWhere(rec, { projectDb: { $eq: { $dbRef: "db_proj1" } } })).toBe(true);
    expect(matchesWhere(rec, { relatedDbs: { $contains: { $dbRef: "db_proj2" } } })).toBe(true);
    expect(matchesWhere(rec, { projectDb: { $eq: { $dbRef: "db_other" } } })).toBe(false);
    expect(matchesWhere(rec, { projectDb: { $eq: "db_proj1" } })).toBe(false);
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
