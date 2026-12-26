import { parseJsonc } from "@flamingo/protocol";
import { describe, expect, it } from "vitest";
import { setJsoncValue } from "../src/project/edit-jsonc.ts";

describe("setJsoncValue", () => {
  it("replaces a value and leaves the comment beside it", () => {
    expect(setJsoncValue(`{\n  "dir": "site", // where it is\n}\n`, ["dir"], "dist")).toBe(`{\n  "dir": "dist", // where it is\n}\n`);
  });

  it("adds a property after the comment of the last one, with a comma only where one was", () => {
    expect(setJsoncValue(`{\n  "a": 1, // one\n  // more to come\n}`, ["b"], 2)).toBe(`{\n  "a": 1, // one\n  "b": 2,\n  // more to come\n}`);
    expect(setJsoncValue(`{\n  "a": 1 /* one */\n}`, ["b"], 2)).toBe(`{\n  "a": 1, /* one */\n  "b": 2\n}`);
    expect(setJsoncValue(`{\n  "a": "x" // one, two\n  , \n}`, ["b"], 2)).toBe(`{\n  "a": "x" // one, two\n  ,\n  "b": 2, \n}`);
  });

  it("keeps to the file's own indentation, line ends and single lines", () => {
    expect(setJsoncValue(`{\r\n\t"a": 1\r\n}`, ["site", "dir"], "dist")).toBe(`{\r\n\t"a": 1,\r\n\t"site": {\r\n\t\t"dir": "dist"\r\n\t}\r\n}`);
    expect(setJsoncValue(`{ "a": 1 }`, ["site", "dir"], "dist")).toBe(`{ "a": 1, "site": { "dir": "dist" } }`);
  });

  it.each([
    ["{}", ["a"]],
    ["{ // nothing yet\n}", ["a", "b"]],
    [`{ "a": {}, }`, ["a", "b"]],
    [`{ "a": { "x": [1, 2,], }, }`, ["a", "b"]],
    [`// first\n{\n  "a": {\n    "x": "// no comment", // a comment\n  },\n}`, ["a", "b"]],
  ])("gives a file that still parses: %s", (text, path) => {
    const before = parseJsonc<{ a?: object }>(text);
    const edited = parseJsonc<Record<string, unknown>>(setJsoncValue(text, path, true));
    expect(edited).toEqual(path.length === 1 ? { a: true } : { a: { ...before.a, b: true } });
  });

  it("refuses to look for a property in something that is no object", () => {
    expect(() => setJsoncValue(`{ "site": "dist" }`, ["site", "dir"], "x")).toThrow("Expected 'site' to be an object");
    expect(() => setJsoncValue("[]", ["a"], 1)).toThrow("holds an object");
  });
});
