import { describe, expect, it } from "vitest";
import { FlamingoError, type FullTextFieldsSpec } from "@flamingo/protocol";
import {
  activeFullTextFields,
  assertEncryptedFullTextSearch,
  fullTextEncryptionDiagnostics,
  fullTextEncryptionReport,
  fullTextIndexSettings,
  prepareRulesBundle,
  type QueryScope,
} from "./index.ts";

const specs: FullTextFieldsSpec[] = [
  { match: "orders/{orderId}", fields: ["note"], unencrypted: true },
  { match: "orders/{orderId}", fields: ["body"] },
  { match: "tickets/{ticketId}", fields: ["note"] },
];
const collection = (collectionPath: string): QueryScope => ({ kind: "collection", collectionPath });

/** The error a search raises, or `null`. */
function refusal(scope: QueryScope, fields?: string[]) {
  try {
    assertEncryptedFullTextSearch(specs, scope, fields);
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(FlamingoError);
    const e = err as FlamingoError;
    return { code: e.code, details: e.details, hint: e.hint };
  }
}

describe("full-text search in a database that encrypts its data", () => {
  it("indexes every entry of a plain database, and only marked ones of an encrypting one", () => {
    expect(activeFullTextFields(specs, false)).toEqual(specs);
    expect(activeFullTextFields(specs, true)).toEqual([specs[0]]);
    // The marker itself changes nothing the index holds.
    expect(fullTextIndexSettings(specs, false)).toEqual(fullTextIndexSettings(specs.map(({ unencrypted: _, ...s }) => s), false));
    expect(fullTextIndexSettings(specs, true)).toEqual([{ match: "orders/{orderId}", fields: ["note"] }]);
  });

  it("stores `unencrypted: false` as no marker", () => {
    const prepared = prepareRulesBundle({ rules: "", fullTextFields: [{ match: "a/{id}", fields: ["x"], unencrypted: false }] });
    expect(prepared.ok && prepared.bundle.fullTextFields).toEqual([{ match: "a/{id}", fields: ["x"] }]);
  });

  it("reports the allowlisted and inactive entries, and refuses unmarked ones at plan/apply", () => {
    expect(fullTextEncryptionReport(specs, false)).toBeUndefined();
    expect(fullTextEncryptionReport([], true)).toBeUndefined();
    expect(fullTextEncryptionReport(specs, true)).toMatchObject({
      unencrypted: [{ index: 0, match: "orders/{orderId}", fields: ["note"] }],
      inactive: [{ index: 1 }, { index: 2 }],
      notice: expect.stringContaining("orders/{orderId} (note)"),
    });
    expect(fullTextEncryptionDiagnostics(specs).map((d) => d.message.split(" ")[0])).toEqual(["fullTextFields.1", "fullTextFields.2"]);
    expect(fullTextEncryptionDiagnostics([specs[0]!])).toEqual([]);
  });

  it("serves searches the allowlisted entries answer completely, and refuses the rest with a hint", () => {
    expect(refusal(collection("orders"), ["note"])).toBeNull();
    // Without fields, every entry reaching the scope is needed, inactive ones included.
    expect(refusal(collection("orders"))).toMatchObject({
      code: "INVALID_QUERY",
      details: { inactiveFullTextFields: [{ index: 1 }], allowlistedFields: ["note"] },
      hint: expect.stringContaining("`unencrypted: true` on fullTextFields.1"),
    });
    expect(refusal(collection("orders"), ["body"])).toMatchObject({ details: { inactiveFullTextFields: [{ index: 1 }] } });
    expect(refusal(collection("tickets"), ["note"])).toMatchObject({ details: { inactiveFullTextFields: [{ index: 2 }] } });
    // A collection group reaches both the allowlisted and the inactive `note` entries.
    expect(refusal({ kind: "group", collectionId: "tickets" }, ["note"])).toMatchObject({
      details: { inactiveFullTextFields: [{ index: 2 }] },
    });
    expect(refusal(collection("orders"), ["title"])).toMatchObject({ details: { fields: ["title"], allowlistedFields: ["note"] } });
    expect(refusal(collection("users"))).toMatchObject({ details: { allowlistedFields: [] }, hint: expect.stringContaining("unencrypted: true") });
  });
});
