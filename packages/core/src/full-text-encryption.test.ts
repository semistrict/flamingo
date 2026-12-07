import { describe, expect, it } from "vitest";
import { FlamingoError, type FullTextFieldsSpec } from "@flamingo/protocol";
import {
  assertFullTextSearchable,
  fullTextEncryptionReport,
  fullTextMarkerDiagnostics,
  markFullTextFieldsUnencrypted,
  prepareRulesBundle,
  type QueryScope,
} from "./index.ts";

const specs: FullTextFieldsSpec[] = [
  { match: "orders/{orderId}", fields: ["note"], unencrypted: true },
  { match: "tickets/{ticketId}", fields: ["body", "title"], unencrypted: true },
];
const collection = (collectionPath: string): QueryScope => ({ kind: "collection", collectionPath });

/** The error a search raises, or `null`. */
function refusal(scope: QueryScope, fields?: string[]) {
  try {
    assertFullTextSearchable(specs, scope, fields);
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(FlamingoError);
    const e = err as FlamingoError;
    return { code: e.code, details: e.details, hint: e.hint };
  }
}

describe("full-text entries", () => {
  it("refuses every entry without `unencrypted: true`, saying exactly what to add", () => {
    const prepared = prepareRulesBundle({
      rules: "",
      fullTextFields: [
        { match: "a/{id}", fields: ["x"], unencrypted: true },
        { match: "b/{id}", fields: ["y", "z"] },
        { match: "c/{id}", fields: ["w"], unencrypted: false },
      ],
    });
    expect(prepared.ok).toBe(false);
    const messages = prepared.ok ? [] : prepared.diagnostics.map((d) => d.message);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatch(/^fullTextFields\.1 \('b\/\{id\}'\): .*Add "unencrypted": true to this entry to store 'y', 'z' unencrypted for search, or remove the entry\.$/);
    expect(messages[1]).toMatch(/^fullTextFields\.2 /);
    expect(fullTextMarkerDiagnostics(specs)).toEqual([]);
    // Messages for entries outside a database name where they come from.
    expect(fullTextMarkerDiagnostics([{ match: "b/{id}", fields: ["y"] }], "flamingo.jsonc fullTextFields")[0]!.message).toMatch(
      /^flamingo\.jsonc fullTextFields\.0 /,
    );
  });

  it("stores every accepted entry with its marker", () => {
    const prepared = prepareRulesBundle({ rules: "", fullTextFields: specs });
    expect(prepared.ok && prepared.bundle.fullTextFields).toEqual(specs);
  });

  it("marks the entries of a bundle stored before every database encrypted, keeping everything else", () => {
    const stored = {
      rules: "rules_version = '1';",
      indexedFields: [{ match: "a/{id}", fields: ["k"] }],
      fullTextFields: [{ match: "a/{id}", fields: ["x"] }, { match: "b/{id}", fields: ["y"], unencrypted: true }, { match: "c/{id}", fields: ["z"], unencrypted: false }],
    };
    const { bundle, marked } = markFullTextFieldsUnencrypted(stored);
    expect(marked).toEqual([
      { index: 0, match: "a/{id}", fields: ["x"] },
      { index: 2, match: "c/{id}", fields: ["z"] },
    ]);
    expect(bundle).toEqual({
      ...stored,
      fullTextFields: [
        { match: "a/{id}", fields: ["x"], unencrypted: true },
        { match: "b/{id}", fields: ["y"], unencrypted: true },
        { match: "c/{id}", fields: ["z"], unencrypted: true },
      ],
    });
    // Nothing to mark: the very same bundle.
    expect(markFullTextFieldsUnencrypted(bundle)).toEqual({ bundle, marked: [] });
    expect(markFullTextFieldsUnencrypted({ rules: "" })).toEqual({ bundle: { rules: "" }, marked: [] });
  });

  it("reports the fields stored unencrypted, and what Flamingo changed when the database started encrypting", () => {
    expect(fullTextEncryptionReport([])).toBeUndefined();
    expect(fullTextEncryptionReport(specs)).toEqual({
      unencrypted: [
        { index: 0, match: "orders/{orderId}", fields: ["note"] },
        { index: 1, match: "tickets/{ticketId}", fields: ["body", "title"] },
      ],
      notice: expect.stringContaining("orders/{orderId} (note); tickets/{ticketId} (body, title)"),
    });
    const marked = [{ index: 1, match: "tickets/{ticketId}", fields: ["body", "title"] }];
    expect(fullTextEncryptionReport(specs, { marked })).toMatchObject({ marked, notice: expect.stringContaining("Flamingo added `unencrypted: true` to fullTextFields.1") });
    const removed = [{ index: 0, match: "drafts/{id}", fields: ["text"] }];
    expect(fullTextEncryptionReport([], { removed })).toMatchObject({
      unencrypted: [],
      removed,
      notice: expect.stringContaining("Flamingo removed full-text entries without `unencrypted: true` that this database ignored"),
    });
  });

  it("serves searches the entries answer, and refuses the rest with a hint", () => {
    expect(refusal(collection("orders"))).toBeNull();
    expect(refusal(collection("orders"), ["note"])).toBeNull();
    expect(refusal({ kind: "group", collectionId: "tickets" }, ["title"])).toBeNull();
    expect(refusal(collection("orders"), ["title"])).toMatchObject({
      code: "INVALID_QUERY",
      details: { fields: ["title"], allowlistedFields: ["note"] },
      hint: expect.stringContaining("unencrypted: true"),
    });
    expect(refusal(collection("users"))).toMatchObject({ details: { allowlistedFields: [] }, hint: expect.stringContaining("unencrypted: true") });
  });
});
