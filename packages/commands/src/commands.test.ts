import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FlamingoError } from "@flamingo/protocol";
import { commandNamed, FLAMINGO_COMMANDS, findCommand, isCommandPermitted, runCommand } from "./index.ts";
import { stubBackend, testAuth } from "./testing.ts";

describe("@flamingo/commands", () => {
  it("names every command uniquely as <group>_<action> with a JSON-Schema-describable input", () => {
    const names = FLAMINGO_COMMANDS.map((c) => c.name);
    expect(names).toHaveLength(47);
    expect(new Set(names).size).toBe(names.length);
    for (const command of FLAMINGO_COMMANDS) {
      expect(command.name).toMatch(/^[a-z]+_[a-z_]+$/);
      expect(z.toJSONSchema(command.input, { io: "input" })).toMatchObject({ type: "object" });
    }
  });

  it("finds commands by name", () => {
    expect(findCommand("records_query")?.title).toBe("Query Records");
    expect(findCommand("records_frobnicate")).toBeUndefined();
    expect(commandNamed("org_manage").name).toBe("org_manage");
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
    const manage = commandNamed("org_manage");
    const input = {
      action: "set_encryption",
      provider: "aws-kms",
      keyArn: "arn:aws:kms:eu-west-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab",
      roleArn: "arn:aws:iam::111122223333:role/flamingo",
    };
    const malformed = { ...input, keyArn: "alias/mine" };

    const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: FlamingoError) => err);
    expect(await refusal(runCommand(manage, backend, testAuth(["org:read"]), input))).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    // A caller without the role is refused for that, whatever it sent.
    const member = { ...testAuth(), uid: "agt_member" };
    expect(await refusal(runCommand(manage, backend, member, malformed))).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    const invalid = await refusal(runCommand(manage, backend, testAuth(), malformed));
    expect(invalid).toMatchObject({ code: "INVALID_QUERY", details: { issues: [{ path: ["keyArn"] }] } });
    expect((invalid as FlamingoError).message).toContain("keyArn: Expected a KMS key ARN");
    expect(calls).toEqual([]);

    expect(await runCommand(manage, backend, testAuth(["org:manage"]), input)).toEqual({ provider: "aws-kms" });
    expect(calls).toEqual([
      {
        provider: "aws-kms",
        keyArn: input.keyArn,
        roleArn: input.roleArn,
      },
    ]);
  });

  it("enforces per-action scopes on consolidated commands before input validation", async () => {
    const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: FlamingoError) => err);
    const backend = stubBackend({
      orgOverview: async () => ({ orgId: "tnt_1" }) as never,
      usageReport: async () => ({ orgId: "tnt_1" }) as never,
      assetsUpload: async () => ({ assetId: "ast_1" }) as never,
      assetsEdit: async () => ({ version: 2 }) as never,
      apisList: async () => ({ apis: [] }) as never,
      apisInstall: async () => ({ id: "gh" }) as never,
      extensionsList: async () => ({ extensions: [], featured: [] }) as never,
      extensionsInstall: async () => ({ id: "comments" }) as never,
    });

    // org_inspect: overview requires org:read, usage requires billing:read
    const orgInspect = commandNamed("org_inspect");
    expect(await runCommand(orgInspect, backend, testAuth(["org:read"]), {})).toEqual({ orgId: "tnt_1" });
    expect(await refusal(runCommand(orgInspect, backend, testAuth(["org:read"]), { section: "usage" }))).toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
    expect(await runCommand(orgInspect, backend, testAuth(["billing:read"]), { section: "usage" })).toEqual({ orgId: "tnt_1" });
    expect(await refusal(runCommand(orgInspect, backend, testAuth(["billing:read"]), { section: "overview" }))).toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });

    // assets_write: upload needs assets:write; edit also needs data:write
    const assetsWrite = commandNamed("assets_write");
    expect(
      await runCommand(assetsWrite, backend, testAuth(["assets:write"]), {
        databaseId: "db_1",
        action: "upload",
        filename: "a.txt",
        mimeType: "text/plain",
      }),
    ).toEqual({ assetId: "ast_1" });
    expect(
      await refusal(runCommand(assetsWrite, backend, testAuth(["assets:write"]), { databaseId: "db_1", action: "edit" })),
    ).toMatchObject({ code: "FORBIDDEN_SCOPE" });

    // apis_manage: list needs data:read, install/remove/request_secret need db:manage
    const apisManage = commandNamed("apis_manage");
    expect(await runCommand(apisManage, backend, testAuth(["data:read"]), { databaseId: "db_1", action: "list" })).toEqual({
      apis: [],
    });
    expect(
      await refusal(runCommand(apisManage, backend, testAuth(["data:read"]), { databaseId: "db_1", action: "install" })),
    ).toMatchObject({ code: "FORBIDDEN_SCOPE" });

    // extensions_manage: list needs org:read or data:read, install/remove need db:manage
    const extManage = commandNamed("extensions_manage");
    expect(await runCommand(extManage, backend, testAuth(["data:read"]), { action: "list" })).toEqual({
      extensions: [],
      featured: [],
    });
    expect(await refusal(runCommand(extManage, backend, testAuth(["data:read"]), { action: "install" }))).toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });
  });

  it("unifies rename, move, and template updates under database_manage(action='update')", async () => {
    const calls: string[] = [];
    const backend = stubBackend({
      databaseRename: async (_auth, input) => {
        calls.push(`rename:${input.databaseId}:${input.name}`);
        return { id: input.databaseId, name: input.name } as never;
      },
      databaseMove: async (_auth, input) => {
        calls.push(`move:${input.databaseId}:${input.folderId}`);
        return { id: input.databaseId, folderId: input.folderId } as never;
      },
      databaseMoveMany: async (_auth, input) => {
        calls.push(`moveMany:${input.databaseIds.join(",")}:${input.folderId}`);
        return { moved: [], folderId: input.folderId };
      },
      databaseTemplateSet: async (_auth, input) => {
        calls.push(`template:${input.databaseId}:${input.template?.title ?? "null"}`);
        return input.template ? ({ databaseId: input.databaseId, title: input.template.title } as never) : null;
      },
    });
    const dbManage = commandNamed("database_manage");
    const auth = testAuth(["db:manage"]);

    expect(await runCommand(dbManage, backend, auth, { action: "update", databaseId: "db_1", name: "Renamed" })).toEqual({
      id: "db_1",
      name: "Renamed",
    });
    expect(
      await runCommand(dbManage, backend, auth, { action: "update", databaseIds: ["db_1", "db_2"], folderId: "fld_1" }),
    ).toEqual({ moved: [], folderId: "fld_1" });
    expect(
      await runCommand(dbManage, backend, auth, {
        action: "update",
        databaseId: "db_1",
        template: { title: "Starter" },
      }),
    ).toEqual({ databaseId: "db_1", title: "Starter" });
    expect(calls).toEqual(["rename:db_1:Renamed", "moveMany:db_1,db_2:fld_1", "template:db_1:Starter"]);
  });

  it("requires every scope requirement, any one scope of each alternative, and nothing for docs", () => {
    const can = (name: string, scopes: string[]) => isCommandPermitted({ scopes }, findCommand(name)!);

    expect(can("org_inspect", ["org:read"])).toBe(true);
    expect(can("org_inspect", ["billing:read"])).toBe(true);
    expect(can("org_inspect", ["data:read"])).toBe(false);
    expect(can("org_manage", ["org:read"])).toBe(false);
    expect(can("org_manage", ["org:manage"])).toBe(true);
    expect(can("org_manage", ["*"])).toBe(true);

    expect(can("database_inspect", ["org:read"])).toBe(true);
    expect(can("database_inspect", ["data:read"])).toBe(false);
    expect(can("database_manage", ["db:manage"])).toBe(true);
    expect(can("database_manage", ["org:read", "data:read"])).toBe(false);

    expect(can("rules_inspect", ["rules:read"])).toBe(true);
    expect(can("rules_manage", ["rules:read"])).toBe(false);
    expect(can("rules_manage", ["rules:write"])).toBe(true);

    expect(can("logs_read", ["data:read"])).toBe(true);
    expect(can("assets_read", ["data:read"])).toBe(true);
    expect(can("assets_write", ["assets:write"])).toBe(true);
    expect(can("apis_manage", ["data:read"])).toBe(true);
    expect(can("apis_manage", ["db:manage"])).toBe(true);
    expect(can("apis_fetch", ["data:write"])).toBe(true);
    expect(can("extensions_manage", ["org:read"])).toBe(true);
    expect(can("extensions_manage", ["data:read"])).toBe(true);
    expect(can("extensions_manage", ["db:manage"])).toBe(true);
    expect(can("tools_manage", ["data:read"])).toBe(true);
    expect(can("tools_manage", ["db:manage"])).toBe(true);
    expect(can("tools_call", ["data:read"])).toBe(true);
    expect(can("tools_call", ["data:write"])).toBe(true);
    expect(can("tools_run", ["data:read"])).toBe(false);
    expect(can("tools_run", ["data:write"])).toBe(true);
    expect(can("sessions_manage", ["sessions:write"])).toBe(true);
    expect(can("docs_get", [])).toBe(true);
  });

  it("gates each tools_manage action by its own scope, and validates a tool before installing it", async () => {
    const installed: unknown[] = [];
    const backend = stubBackend({
      toolsList: async () => ({ tools: [] }),
      toolsInstall: async (_auth, input) => {
        installed.push(input);
        return { name: input.name };
      },
    });
    const manage = commandNamed("tools_manage");
    const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: FlamingoError) => err);
    const tool = { description: "Count tasks.", kind: "query", source: "export default async () => 1;" };

    expect(await runCommand(manage, backend, testAuth(["data:read"]), { databaseId: "db_1", action: "list" })).toEqual({ tools: [] });
    expect(
      await refusal(runCommand(manage, backend, testAuth(["data:read"]), { databaseId: "db_1", action: "install", name: "count", tool })),
    ).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    expect(
      await refusal(runCommand(manage, backend, testAuth(), { databaseId: "db_1", action: "install", name: "9lives", tool })),
    ).toMatchObject({ code: "INVALID_QUERY" });
    expect(
      await refusal(runCommand(manage, backend, testAuth(), { databaseId: "db_1", action: "install", name: "count", tool: { ...tool, kind: "job" } })),
    ).toMatchObject({ code: "INVALID_QUERY" });
    expect(installed).toEqual([]);

    await runCommand(manage, backend, testAuth(["db:manage"]), { databaseId: "db_1", action: "install", name: "count", tool });
    expect(installed).toEqual([
      {
        databaseId: "db_1",
        name: "count",
        tool: { ...tool, input: { type: "object" }, visibility: "public" },
      },
    ]);
  });
});
