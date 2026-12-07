import { describe, expect, it } from "vitest";
import {
  batchOperationAccess,
  BatchOperationsSchema,
  checkToolValue,
  FlamingoError,
  isReservedPath,
  MAX_BATCH_ASSERTS,
  MAX_BATCH_OPS,
  parseToolDefinition,
  toolInfo,
} from "./index.ts";

function refusal(fn: () => unknown): FlamingoError {
  try {
    fn();
  } catch (err) {
    if (err instanceof FlamingoError) return err;
    throw err;
  }
  throw new Error("expected a FlamingoError");
}

describe("database tools", () => {
  it("parses a tool definition, filling in defaults and refusing anything else", () => {
    const tool = parseToolDefinition("count", { description: "Count.", kind: "query", source: "export default () => 1;" });
    expect(tool).toEqual({
      description: "Count.",
      kind: "query",
      input: { type: "object" },
      visibility: "public",
      source: "export default () => 1;",
    });
    expect(toolInfo("count", tool)).toEqual({
      name: "count",
      description: "Count.",
      kind: "query",
      visibility: "public",
      input: { type: "object" },
    });

    expect(refusal(() => parseToolDefinition("1count", tool)).message).toBe("Invalid tool name '1count'.");
    expect(refusal(() => parseToolDefinition("count", { ...tool, kind: "job" })).message).toContain("kind:");
    expect(refusal(() => parseToolDefinition("count", { ...tool, extra: true })).message).toContain("extra");
    expect(refusal(() => parseToolDefinition("count", { ...tool, input: { type: "string" } })).message).toContain(
      'Must be a JSON Schema with "type": "object"',
    );
    expect(refusal(() => parseToolDefinition("count", { ...tool, source: "x".repeat(256 * 1024 + 1) })).message).toContain("256 KiB");
  });

  it("checks values against a tool's JSON Schemas", () => {
    const input = {
      type: "object",
      properties: { status: { type: "string", enum: ["open", "done"] }, limit: { type: "integer", minimum: 1 } },
      required: ["status"],
    };
    expect(checkToolValue("count", "input", input, { status: "open", limit: 3 })).toEqual({ status: "open", limit: 3 });
    // Properties a schema does not mention pass through, as JSON Schema says.
    expect(checkToolValue("count", "input", { type: "object" }, { anything: [1, 2] })).toEqual({ anything: [1, 2] });

    const bad = refusal(() => checkToolValue("count", "input", input, { status: "late", limit: 0 }));
    expect(bad.code).toBe("INVALID_QUERY");
    expect(bad.message).toMatch(/^Invalid input for tool 'count': status: /);
    expect(bad.details.issues).toHaveLength(2);
    expect(refusal(() => checkToolValue("count", "output", { type: "object" }, 5)).message).toContain("output schema rejects");
  });

  it("reserves flamingo:tools", () => {
    expect(isReservedPath("flamingo:tools/count")).toBe(true);
  });
});

describe("batch preconditions", () => {
  const query = { collection: "seats", where: { taken: false } };

  it("allows up to 100 writes and 100 preconditions in one batch", () => {
    const writes = Array.from({ length: MAX_BATCH_OPS }, (_, i) => ({ op: "delete", path: `t/${i}` }));
    const asserts = Array.from({ length: MAX_BATCH_ASSERTS }, (_, i) => ({ op: "assert", path: `t/${i}`, version: null }));
    expect(BatchOperationsSchema.safeParse([...asserts, ...writes]).success).toBe(true);
    expect(BatchOperationsSchema.safeParse([...writes, { op: "delete", path: "t/x" }]).success).toBe(false);
    expect(BatchOperationsSchema.safeParse([...asserts, { op: "assert", path: "t/x", version: 1 }]).success).toBe(false);
    expect(BatchOperationsSchema.safeParse([{ op: "assert", path: "t/1", version: 0 }]).success).toBe(false);
    const parsed = BatchOperationsSchema.parse([{ op: "assertQuery", query, records: [{ path: "seats/s1", version: 2 }] }]);
    expect(parsed[0]).toMatchObject({ op: "assertQuery", query: { collection: "seats", limit: 25 } });
  });

  it("says what each operation reads or writes", () => {
    expect(batchOperationAccess({ op: "create", collection: "a", data: {} })).toEqual({ access: "write", path: "a" });
    expect(batchOperationAccess({ op: "delete", path: "a/1" })).toEqual({ access: "write", path: "a/1" });
    expect(batchOperationAccess({ op: "assert", path: "a/1", version: 1 })).toEqual({ access: "read", path: "a/1" });
    const [assertQuery] = BatchOperationsSchema.parse([{ op: "assertQuery", query, records: [] }]);
    expect(batchOperationAccess(assertQuery!)).toEqual({ access: "read", path: "seats" });
  });
});
