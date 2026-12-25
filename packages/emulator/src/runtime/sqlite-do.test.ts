import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeSqlStorage } from "./sqlite-do.ts";

describe("NodeSqlStorage", () => {
  let db: DatabaseSync;
  let sql: NodeSqlStorage;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    sql = new NodeSqlStorage(db, ":memory:");
    sql.exec("CREATE TABLE blobs (content BLOB)");
  });

  afterEach(() => db.close());

  // Node 22 binds some of these as NULL when handed them as they are.
  it.each([
    ["an empty ArrayBuffer", new ArrayBuffer(0)],
    ["a view of an empty ArrayBuffer", new Uint8Array(new ArrayBuffer(0))],
    ["an empty view of a buffer with bytes", new Uint8Array(new ArrayBuffer(8), 4, 0)],
  ])("stores %s as an empty blob, not as NULL", (_name, value) => {
    sql.exec("INSERT INTO blobs (content) VALUES (?)", value);

    const row = sql
      .exec<{ type: string; content: ArrayBuffer }>("SELECT typeof(content) AS type, content FROM blobs")
      .one();
    expect(row.type).toBe("blob");
    expect(row.content).toBeInstanceOf(ArrayBuffer);
    expect(row.content.byteLength).toBe(0);
  });

  it("stores only the bytes a view covers", () => {
    sql.exec("INSERT INTO blobs (content) VALUES (?)", new Uint8Array([1, 2, 3, 4]).subarray(1, 3));

    const { content } = sql.exec<{ content: ArrayBuffer }>("SELECT content FROM blobs").one();
    expect([...new Uint8Array(content)]).toEqual([2, 3]);
  });
});
