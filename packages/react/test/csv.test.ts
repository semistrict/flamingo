import { describe, expect, it } from "vitest";
import { parseCsv, toCsv } from "../src/csv/index.ts";

describe("parseCsv", () => {
  it.each<[why: string, text: string, rows: object[]]>([
    ["names from the first line", "name,total\nAda,3\nBob,", [{ name: "Ada", total: "3" }, { name: "Bob", total: "" }]],
    ["Excel's file with semicolons", "\uFEFFname;total\r\nAda;1,5\r\n", [{ name: "Ada", total: "1,5" }]],
    ["tabs", "a\tb\n1\t2", [{ a: "1", b: "2" }]],
    ["quoted values", 'name,note\n"Lovelace, Ada","said ""hi""\nand left"\n', [{ name: "Lovelace, Ada", note: 'said "hi"\nand left' }]],
    ["a delimiter that is only in a quoted name", '"a;b;c",d\n1,2', [{ "a;b;c": "1", d: "2" }]],
    ["empty lines, and lines too short or too long", "a,b\n\n1\n1,2,3\n\n", [{ a: "1", b: "" }, { a: "1", b: "2" }]],
    ["columns without a name, or with the same", "a,,a\n1,2,3", [{ a: "1", "Column 2": "2", "a 2": "3" }]],
    ["a quote that is never closed", 'a,b\n1,"2\n3', [{ a: "1", b: "2\n3" }]],
    ["only names", "a,b\n", []],
    ["nothing", "", []],
  ])("reads %s", (_why, text, rows) => {
    expect(parseCsv(text)).toEqual(rows);
  });
});

describe("toCsv", () => {
  const lines = (text: string) => text.replace("\uFEFF", "").trimEnd().split("\r\n");

  it("writes the fields of all rows, quoted where they need it", () => {
    const rows = [{ name: 'Ada "A"', total: 1.5 }, { name: "a,b", paid: true, on: new Date(0), tags: ["x"] }, { name: null }];
    expect(lines(toCsv(rows))).toEqual([
      "name,total,paid,on,tags",
      '"Ada ""A""",1.5,,,',
      '"a,b",,true,1970-01-01T00:00:00.000Z,"[""x""]"',
      ",,,,",
    ]);
  });

  it("writes the columns it is given", () => {
    expect(lines(toCsv([{ total: 2 }], [{ header: "Twice", value: ({ total }) => total * 2 }]))).toEqual(["Twice", "4"]);
  });

  it("lets no text run as a formula, and leaves numbers alone", () => {
    const texts = ["=1+1", "@SUM(A1)", "-2+3+cmd|' /C calc'!A0", "+49 30 5550-131", "-5", "fine"];
    expect(lines(toCsv(texts.map((text) => ({ text })))).slice(1)).toEqual(["'=1+1", "'@SUM(A1)", "'-2+3+cmd|' /C calc'!A0", "+49 30 5550-131", "-5", "fine"]);
    expect(lines(toCsv([{ total: -5 }]))).toEqual(["total", "-5"]);
  });

  it("writes what parseCsv reads", () => {
    const rows = [{ name: "Lovelace, Ada", note: 'said "hi"\nand left', space: " x " }];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
});
