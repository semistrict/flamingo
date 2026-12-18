import { describe, expect, it } from "vitest";
import { BindingNameSchema, ENV_TYPES, FlamingoError, isReservedPath, parseBindingDefinition, type CodeCaller } from "./index.ts";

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

  it("names bindings like env entries (upper snake case), never DB, CALLER or APIS", () => {
    for (const name of ["BILLING", "ISSUE_QUEUE", "STOCK_2", "X"]) expect(BindingNameSchema.safeParse(name).success).toBe(true);
    for (const name of ["Billing", "votes", "DB", "CALLER", "APIS", "_X", "2FAST", "MY-BINDING", "A.B", ""]) {
      expect(BindingNameSchema.safeParse(name).success).toBe(false);
    }
    expect(refusal(() => parseBindingDefinition("Tracker", { description: "x", source: "y" })).message).toContain("upper snake case");
    expect(refusal(() => parseBindingDefinition("DB", { description: "x", source: "y" })).message).toContain("reserved");
    expect(refusal(() => parseBindingDefinition("APIS", { description: "x", source: "y" })).message).toContain("reserved");
  });

  it("declares readonly APIS: FlamingoApis on BindingEnv only (never on CodeEnv)", () => {
    const codeEnvMatch = /interface CodeEnv \{([\s\S]*?)\n\}/.exec(ENV_TYPES);
    const bindingEnvMatch = /interface BindingEnv \{([\s\S]*?)\n\}/.exec(ENV_TYPES);
    expect(codeEnvMatch).not.toBeNull();
    expect(bindingEnvMatch).not.toBeNull();
    expect(codeEnvMatch![1]).not.toContain("APIS");
    expect(bindingEnvMatch![1]).toContain("readonly APIS: FlamingoApis;");
    expect(ENV_TYPES).toContain("interface FlamingoGrantedResource");
    expect(ENV_TYPES).toContain("type FlamingoApiGrantState");
    expect(ENV_TYPES).toContain("interface FlamingoApiGrantsOptions");
    expect(ENV_TYPES).toContain("interface FlamingoApiCapability");
    expect(ENV_TYPES).toContain("interface FlamingoApis");
  });

  it("reserves flamingo:bindings", () => {
    expect(isReservedPath("flamingo:bindings/BILLING")).toBe(true);
  });

  it("keeps CodeCaller and ENV_TYPES FlamingoCaller declarations in sync", () => {
    const sample: CodeCaller = {
      uid: "usr_1",
      principalType: "user",
      name: "Ada",
      roles: ["member"],
      teams: ["platform", "design"],
      team_leads: ["platform"],
      is_guest: false,
      agent: null,
      session: null,
    };
    const expectedKeys: Record<keyof CodeCaller, true> = {
      uid: true,
      principalType: true,
      name: true,
      roles: true,
      teams: true,
      team_leads: true,
      is_guest: true,
      agent: true,
      session: true,
    };
    expect(Object.keys(sample).sort()).toEqual(Object.keys(expectedKeys).sort());

    const match = /interface FlamingoCaller \{([\s\S]*?)\n\}/.exec(ENV_TYPES);
    expect(match).not.toBeNull();
    const body = match![1]!.replace(/\/\*[\s\S]*?\*\//g, "");
    const declaredFields = new Map<string, string>();
    for (const rawLine of body.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const prop = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+);$/.exec(line);
      expect(prop, `unexpected FlamingoCaller line: ${line}`).not.toBeNull();
      declaredFields.set(prop![1]!, prop![2]!);
    }

    expect([...declaredFields.keys()].sort()).toEqual(Object.keys(expectedKeys).sort());
    expect(declaredFields.get("teams")).toBe("string[]");
    expect(declaredFields.get("team_leads")).toBe("string[]");
    expect(declaredFields.get("is_guest")).toBe("boolean");
  });
});
