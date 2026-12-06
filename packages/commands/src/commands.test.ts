import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FLAMINGO_COMMANDS, findCommand, isCommandPermitted } from "./index.ts";

describe("@flamingo/commands", () => {
  it("names every command uniquely as <group>_<action> with a JSON-Schema-describable input", () => {
    const names = FLAMINGO_COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const command of FLAMINGO_COMMANDS) {
      expect(command.name).toMatch(/^[a-z]+_[a-z_]+$/);
      expect(z.toJSONSchema(command.input, { io: "input" })).toMatchObject({ type: "object" });
    }
  });

  it("finds commands by name", () => {
    expect(findCommand("records_query")?.title).toBe("Query Records");
    expect(findCommand("records_frobnicate")).toBeUndefined();
  });

  it("requires every scope requirement, any one scope of each alternative, and nothing for docs", () => {
    const can = (name: string, scopes: string[]) => isCommandPermitted({ scopes }, findCommand(name)!);

    expect(can("org_overview", ["org:read"])).toBe(true);
    expect(can("org_overview", ["data:read"])).toBe(false);

    expect(can("org_theme_get", ["org:read"])).toBe(true);
    expect(can("extensions_list", ["org:read"])).toBe(true);
    expect(can("extensions_list", ["data:read"])).toBe(true);
    expect(can("extensions_list", ["db:manage"])).toBe(false);
    expect(can("org_theme_set", ["org:read"])).toBe(false);
    expect(can("org_theme_set", ["org:manage"])).toBe(true);
    expect(can("org_theme_set", ["*"])).toBe(true);

    expect(can("database_clone", ["db:manage"])).toBe(true);
    expect(can("database_clone", ["org:read", "data:read"])).toBe(false);

    expect(can("folders_create", ["org:read"])).toBe(false);
    expect(can("folders_create", ["db:manage"])).toBe(true);
    expect(can("folders_rename", ["db:manage"])).toBe(true);
    expect(can("folders_delete", ["db:manage"])).toBe(true);
    expect(can("database_rename", ["db:manage"])).toBe(true);
    expect(can("database_move", ["db:manage"])).toBe(true);
    expect(can("database_summary", ["org:read"])).toBe(true);
    expect(can("database_audit_log", ["org:read"])).toBe(true);
    expect(can("org_audit_log", ["org:read"])).toBe(true);

    expect(can("assets_edit", ["assets:write"])).toBe(false);
    expect(can("assets_edit", ["assets:write", "data:write"])).toBe(true);
    expect(can("assets_edit", ["*"])).toBe(true);

    expect(can("docs_get", [])).toBe(true);
  });
});
