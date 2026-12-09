import { describe, expect, it } from "vitest";
import { BindingNameSchema, FlamingoError, isReservedPath, parseBindingDefinition } from "./index.ts";

function refusal(fn: () => unknown): FlamingoError {
  try {
    fn();
  } catch (err) {
    if (err instanceof FlamingoError) return err;
    throw err;
  }
  throw new Error("expected a FlamingoError");
}

describe("stored bindings", () => {
  it("parses a binding definition and refuses anything else", () => {
    const binding = { description: "Greets.", source: "export default class { hello() {} }" };
    expect(parseBindingDefinition("GREETER", binding)).toEqual(binding);
    // Its declarations come from its source: there is no separate types field.
    expect(refusal(() => parseBindingDefinition("GREETER", { ...binding, types: "interface Greeter {}" })).message).toContain("types");
    expect(refusal(() => parseBindingDefinition("GREETER", { ...binding, extra: 1 })).message).toContain("extra");
    expect(refusal(() => parseBindingDefinition("GREETER", { description: "x" })).message).toContain("source");
    expect(refusal(() => parseBindingDefinition("GREETER", { ...binding, source: "x".repeat(256 * 1024 + 1) })).message).toContain("256 KiB");
  });

  it("names bindings like env entries (upper snake case), never DB or CALLER", () => {
    for (const name of ["BILLING", "ISSUE_QUEUE", "STOCK_2", "X"]) expect(BindingNameSchema.safeParse(name).success).toBe(true);
    for (const name of ["Billing", "votes", "DB", "CALLER", "_X", "2FAST", "MY-BINDING", "A.B", ""]) {
      expect(BindingNameSchema.safeParse(name).success).toBe(false);
    }
    expect(refusal(() => parseBindingDefinition("Tracker", { description: "x", source: "y" })).message).toContain("upper snake case");
    expect(refusal(() => parseBindingDefinition("DB", { description: "x", source: "y" })).message).toContain("reserved");
  });

  it("reserves flamingo:bindings", () => {
    expect(isReservedPath("flamingo:bindings/BILLING")).toBe(true);
  });
});
