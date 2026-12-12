import { describe, expect, it } from "vitest";
import { parseCsvImport } from "./csv.ts";

describe("CSV import", () => {
  it("infers whole columns, preserving codes, precision, quoting and multiline text", () => {
    const source = '\ufeff sku ,value,note,live,mixed,big\r\n001,12.50,"one, ""two""\r\nthree",true,1,9007199254740993\r\n002,,,false,no,3\r\n';
    const { records } = parseCsvImport(source, "shops/one/items");
    expect(records.map((r) => r.data)).toEqual([
      { sku: "001", value: 12.5, note: 'one, "two"\r\nthree', live: true, mixed: "1", big: "9007199254740993" },
      { sku: "002", value: null, note: null, live: false, mixed: "no", big: "3" },
    ]);
    expect(parseCsvImport(source, "items", { allText: true }).records[1]?.data).toMatchObject({ live: "false", value: "" });
  });

  it.each(["", "a,b", "a,a\n1,2", "a,\n1,2", "a,b\n1", 'a\n"bad', "__proto__\nx", "$secret\nx"])(
    "rejects invalid CSV %j", (source) => expect(() => parseCsvImport(source, "items")).toThrow(),
  );

  it("validates the whole key column and destination before importing", () => {
    for (const value of ["a", "a/b", ""]) {
      expect(() => parseCsvImport("key,v\na,1\n" + value + ",2", "items", { idColumn: "key" })).toThrow();
    }
    expect(() => parseCsvImport("key\na", "items", { idColumn: "missing" })).toThrow();
    expect(() => parseCsvImport("key\na", "flamingo:pages")).toThrow();
  });
});
