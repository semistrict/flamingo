import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FlamingoError } from "@flamingo/protocol";
import { commandNamed, FLAMINGO_COMMANDS, findCommand, isCommandPermitted, runCommand } from "./index.ts";
import { stubBackend, testAuth } from "./testing.ts";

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
    expect(commandNamed("org_encryption_set").name).toBe("org_encryption_set");
  });

  it("runs a command from untrusted input: scopes, then the caller's role, then the input schema, then the backend", async () => {
    const calls: unknown[] = [];
    const admins = new Set(["agt_1"]);
    const backend = stubBackend({
      assertOrgAdmin: async (auth) => {
        if (!admins.has(auth.uid!)) throw new FlamingoError("FORBIDDEN_SCOPE", "Only organization admins can do that.");
      },
      orgEncryptionSet: async (_auth, input) => {
        calls.push(input);
        return { provider: "aws-kms" } as never;
      },
    });
    const set = commandNamed("org_encryption_set");
    const input = {
      provider: "aws-kms",
      keyArn: "arn:aws:kms:eu-west-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab",
      roleArn: "arn:aws:iam::111122223333:role/flamingo",
    };
    const malformed = { ...input, keyArn: "alias/mine" };

    const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: FlamingoError) => err);
    expect(await refusal(runCommand(set, backend, testAuth(["org:read"]), input))).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    // A caller without the role is refused for that, whatever it sent.
    const member = { ...testAuth(), uid: "agt_member" };
    expect(await refusal(runCommand(set, backend, member, malformed))).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    const invalid = await refusal(runCommand(set, backend, testAuth(), malformed));
    expect(invalid).toMatchObject({ code: "INVALID_QUERY", details: { issues: [{ path: ["keyArn"] }] } });
    expect((invalid as FlamingoError).message).toContain("keyArn: Expected a KMS key ARN");
    expect(calls).toEqual([]);

    expect(await runCommand(set, backend, testAuth(["org:manage"]), input)).toEqual({ provider: "aws-kms" });
    expect(calls).toEqual([input]);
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
