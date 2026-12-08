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
    expect(parseBindingDefinition("Greeter", binding)).toEqual(binding);
    // Its declarations come from its source: there is no separate types field.
    expect(refusal(() => parseBindingDefinition("Greeter", { ...binding, types: "interface Greeter {}" })).message).toContain("types");
    expect(refusal(() => parseBindingDefinition("Greeter", { ...binding, extra: 1 })).message).toContain("extra");
    expect(refusal(() => parseBindingDefinition("Greeter", { description: "x" })).message).toContain("source");
    expect(refusal(() => parseBindingDefinition("Greeter", { ...binding, source: "x".repeat(256 * 1024 + 1) })).message).toContain("256 KiB");
  });

  it("names bindings like env entries, never DB or CALLER", () => {
    for (const name of ["Billing", "votes", "Stock_2"]) expect(BindingNameSchema.safeParse(name).success).toBe(true);
    for (const name of ["DB", "CALLER", "2fast", "my-binding", "a.b", ""]) expect(BindingNameSchema.safeParse(name).success).toBe(false);
    expect(refusal(() => parseBindingDefinition("DB", { description: "x", source: "y" })).message).toContain("reserved");
  });

  it("reserves flamingo:bindings", () => {
    expect(isReservedPath("flamingo:bindings/Billing")).toBe(true);
  });
});
