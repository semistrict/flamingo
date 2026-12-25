import { describe, expect, it } from "vitest";
import { FlamingoError } from "./errors.ts";
import { parseSeedFile } from "./seed-file.ts";

const RECORD = { collection: "tasks", id: "task_1", data: { title: "Paint" } };

describe("parseSeedFile", () => {
  it("reads a list of records, alone or as documents, with comments", () => {
    expect(parseSeedFile(JSON.stringify([RECORD]), "seed.json")).toEqual([RECORD]);
    expect(parseSeedFile(`{ // all of them\n "documents": [${JSON.stringify(RECORD)}], }`, "seed.jsonc")).toEqual([RECORD]);
  });

  it.each([
    ["records by collection", { tasks: { task_1: { title: "Paint" } } }, "Invalid seed file 'seed.jsonc': it is not a list of records."],
    ["a list under another name", { records: [RECORD] }, "it is not a list of records."],
    ["a record without data", [RECORD, { collection: "tasks", title: "Paint" }], "record 2, 'data':"],
    ["nothing", null, "it is not a list of records."],
  ])("says what is wrong with %s, and what it should be", (_what, file, message) => {
    const error = (() => {
      try {
        return parseSeedFile(JSON.stringify(file), "seed.jsonc");
      } catch (err) {
        return err;
      }
    })() as FlamingoError;
    expect(error).toBeInstanceOf(FlamingoError);
    expect(error.message).toContain(message);
    expect(error.hint).toContain('"documents": [{ "collection"');
  });
});
