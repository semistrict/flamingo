import { describe, expect, it } from "vitest";
import { FlamingoError } from "./errors.ts";
import { parseSeedFile } from "./seed-file.ts";

const RECORD = { collection: "tasks", id: "task_1", data: { title: "Paint" } };

const read = (file: unknown) => parseSeedFile(JSON.stringify(file), "seed.jsonc");

function refusal(file: unknown): FlamingoError {
  try {
    read(file);
  } catch (err) {
    expect(err).toBeInstanceOf(FlamingoError);
    return err as FlamingoError;
  }
  throw new Error("The file was read.");
}

describe("parseSeedFile", () => {
  it("reads records by collection and ID, with comments", () => {
    expect(parseSeedFile(`{ // all of them\n "tasks": { "task_1": { "title": "Paint", }, }, }`, "seed.jsonc")).toEqual([RECORD]);
  });

  it("reads the collections inside a record, each record after the one it is in", () => {
    const file = {
      channels: {
        dev: { title: "Development", "/threads": { t_1: { title: "Paint", "/replies": { r_1: { body: "Done" } } } } },
        qa: { title: "QA" },
      },
    };
    expect(read(file)).toEqual([
      { collection: "channels", id: "dev", data: { title: "Development" } },
      { collection: "channels/dev/threads", id: "t_1", data: { title: "Paint" } },
      { collection: "channels/dev/threads/t_1/replies", id: "r_1", data: { body: "Done" } },
      { collection: "channels", id: "qa", data: { title: "QA" } },
    ]);
  });

  it("keeps a field that holds an object a field", () => {
    expect(read({ tasks: { t: { size: { width: 2 } } } })).toEqual([{ collection: "tasks", id: "t", data: { size: { width: 2 } } }]);
  });

  it("reads a list of records that have no IDs", () => {
    expect(read({ tasks: [{ title: "Paint" }, {}] })).toEqual([
      { collection: "tasks", data: { title: "Paint" } },
      { collection: "tasks", data: {} },
    ]);
  });

  it("makes a record without fields, unless it only says where its collections are", () => {
    expect(read({ channels: { empty: {}, dev: { "/threads": { t_1: {} } } } })).toEqual([
      { collection: "channels", id: "empty", data: {} },
      { collection: "channels/dev/threads", id: "t_1", data: {} },
    ]);
  });

  it("reads a collection called documents", () => {
    expect(read({ documents: { d_1: { title: "Lease" } } })).toEqual([{ collection: "documents", id: "d_1", data: { title: "Lease" } }]);
    expect(read({ documents: [{ title: "Lease", collection: "legal" }] })).toEqual([
      { collection: "documents", data: { title: "Lease", collection: "legal" } },
    ]);
  });

  it("still reads the flat lists of older sites, alone or as documents", () => {
    expect(read([RECORD])).toEqual([RECORD]);
    expect(read({ documents: [RECORD] })).toEqual([RECORD]);
  });

  it.each([
    ["nothing", null, "it is not an object with a collection under each name."],
    ["a path for a collection", { "channels/dev/threads": {} }, "'channels/dev/threads' is not the name of a collection."],
    ["a collection that is a value", { tasks: "Paint" }, "the collection 'tasks' is neither records by ID nor a list of them."],
    ["fields where records should be", { tasks: { title: "Paint" } }, "the record 'tasks/title' is not an object of its fields."],
    ["a list item that is a value", { tasks: ["Paint"] }, "record 1 of 'tasks' is not an object of its fields."],
    ["a nested path", { channels: { dev: { "/threads/t_1/replies": {} } } }, `'/threads/t_1/replies' in 'channels/dev' is not "/" and`],
    ["a collection in a record without an ID", { channels: [{ "/threads": {} }] }, "record 1 of 'channels' needs an ID"],
    ["a flat record without data", [RECORD, { collection: "tasks", title: "Paint" }], "record 2, 'data':"],
  ])("says what is wrong with %s, and what it should be", (_what, file, message) => {
    const error = refusal(file);
    expect(error.message).toContain("Invalid seed file 'seed.jsonc': ");
    expect(error.message).toContain(message);
    expect(error.hint).toContain('"/threads": {');
  });
});
