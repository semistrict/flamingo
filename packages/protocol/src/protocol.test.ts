import { describe, expect, it } from "vitest";
import {
  createId,
  FlamingoError,
  formatApiKey,
  matchPathTemplate,
  parseApiKey,
  parseCollectionPath,
  parseDocumentPath,
} from "./index.ts";

describe("@flamingo/protocol", () => {
  it("generates prefixed time-sortable IDs", () => {
    const a = createId("tenant", 1_700_000_000_000);
    const b = createId("tenant", 1_700_000_001_000);
    expect(a.startsWith("tnt_")).toBe(true);
    expect(b.startsWith("tnt_")).toBe(true);
    expect(a < b).toBe(true);
  });

  it("formats and parses prefix-routed API keys", () => {
    const tenantId = createId("tenant");
    const keyId = createId("key");
    const secret = "0123456789abcdef0123456789abcdef";
    const key = formatApiKey(tenantId, keyId, secret);
    expect(parseApiKey(key)).toEqual({ orgId: tenantId, tenantId, keyId, secret, raw: key });
    const orgId = createId("org");
    const orgKey = formatApiKey(orgId, keyId, secret);
    expect(parseApiKey(orgKey)).toEqual({ orgId, tenantId: orgId, keyId, secret, raw: orgKey });
    expect(parseApiKey("invalid")).toBeNull();
  });

  it("parses nested collection/document paths and templates", () => {
    const col = parseCollectionPath("/users/usr_1/posts/");
    expect(col).toEqual({
      collectionPath: "users/usr_1/posts",
      collectionName: "posts",
      segments: ["users", "usr_1", "posts"],
    });

    const doc = parseDocumentPath("users/usr_1/posts/rec_1");
    expect(doc).toEqual({
      documentPath: "users/usr_1/posts/rec_1",
      collectionPath: "users/usr_1/posts",
      collectionName: "posts",
      id: "rec_1",
      segments: ["users", "usr_1", "posts", "rec_1"],
    });

    expect(
      matchPathTemplate("sessions/{sessionId}/messages/{msgId}", "sessions/ses_1/messages/rec_9"),
    ).toEqual({ sessionId: "ses_1", msgId: "rec_9" });

    expect(() => parseCollectionPath("users/usr_1")).toThrow(FlamingoError);
    expect(() => parseDocumentPath("_internal/x")).toThrow(FlamingoError);
    expect(parseDocumentPath("_sessions/ses_1", { allowSystem: true }).collectionName).toBe(
      "_sessions",
    );
  });

  it("supports namespaced collections and reserves the flamingo: namespace for built-ins", () => {
    expect(parseDocumentPath("crm:contacts/c1/crm:notes/n1")).toEqual({
      documentPath: "crm:contacts/c1/crm:notes/n1",
      collectionPath: "crm:contacts/c1/crm:notes",
      collectionName: "crm:notes",
      id: "n1",
      segments: ["crm:contacts", "c1", "crm:notes", "n1"],
    });
    expect(parseDocumentPath("flamingo:pages/pg_1")).toEqual({
      documentPath: "flamingo:pages/pg_1",
      collectionPath: "flamingo:pages",
      collectionName: "flamingo:pages",
      id: "pg_1",
      segments: ["flamingo:pages", "pg_1"],
    });
    expect(() => parseCollectionPath("flamingo:secrets")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:pages, flamingo:apis).",
    );
    expect(() => parseCollectionPath("users/u1/flamingo:pages")).toThrow(
      "The 'flamingo:' namespace is reserved for built-in top-level collections (flamingo:pages, flamingo:apis).",
    );
    expect(parseCollectionPath("flamingo:apis").collectionPath).toBe("flamingo:apis");
    expect(() => parseCollectionPath("crm:")).toThrow("Invalid collection segment 'crm:'");
    expect(() => parseCollectionPath("a:b:c")).toThrow("Invalid collection segment 'a:b:c'");
    expect(() => parseDocumentPath("posts/a:b")).toThrow("Invalid document ID 'a:b'");
  });

  it("produces canonical self-healing error envelopes", () => {
    const err = new FlamingoError("RULE_DENIED", "Write denied", {
      details: { failedExpr: "resource.ownerId == auth.uid" },
    });
    expect(err.status).toBe(403);
    expect(err.toEnvelope()).toEqual({
      error: {
        code: "RULE_DENIED",
        message: "Write denied",
        retryable: false,
        details: { failedExpr: "resource.ownerId == auth.uid" },
        hint: "Call rules_test with the current auth and record to verify permissions.",
      },
    });
  });
});
