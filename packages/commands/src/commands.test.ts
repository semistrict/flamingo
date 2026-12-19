import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { FlamingoError } from "@flamingo/protocol";
import { commandNamed, FLAMINGO_COMMANDS, findCommand, isCommandPermitted, runCommand } from "./index.ts";
import { stubBackend, testAuth } from "./testing.ts";

describe("@flamingo/commands", () => {
  it("names every command uniquely as <group>_<action> with a JSON-Schema-describable input", () => {
    const names = FLAMINGO_COMMANDS.map((c) => c.name);
    expect(names).toHaveLength(68);
    expect(names).toContain("records_get");
    expect(names).toContain("pages_manage");
    expect(names).toContain("comments_manage");
    expect(names).toContain("connections_catalog");
    expect(new Set(names).size).toBe(names.length);
    for (const command of FLAMINGO_COMMANDS) {
      expect(command.name).toMatch(/^[a-z]+_[a-z_]+$/);
      expect(z.toJSONSchema(command.input, { io: "input" })).toMatchObject({ type: "object" });
    }
  });

  it("validates records_get document paths, scopes, annotations, and normalizes path before calling backend.recordsGet", async () => {
    const get = commandNamed("records_get");
    expect(get.requiredScopes).toEqual(["data:read"]);
    expect(get.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(isCommandPermitted(testAuth(["data:read"]), get)).toBe(true);
    expect(isCommandPermitted(testAuth(["org:read"]), get)).toBe(false);

    // Valid document paths (even segments) vs invalid collection/malformed paths
    expect(get.input.safeParse({ databaseId: "db_1", path: "tasks/t_1" }).success).toBe(true);
    expect(get.input.safeParse({ databaseId: "db_1", path: "/users/u_1/notes/n_2/" }).success).toBe(true);
    expect(get.input.safeParse({ databaseId: "db_1", path: "flamingo:pages/pg_1" }).success).toBe(true);
    expect(get.input.safeParse({ databaseId: "db_1", path: "tasks" }).success).toBe(false);
    expect(get.input.safeParse({ databaseId: "db_1", path: "tasks/t_1/comments" }).success).toBe(false);
    expect(get.input.safeParse({ databaseId: "db_1", path: "tasks/.." }).success).toBe(false);

    const record = {
      id: "t_1",
      collection: "tasks",
      path: "tasks/t_1",
      version: 2,
      ownerId: null,
      sessionId: null,
      createdBy: null,
      updatedBy: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      data: { title: "Hello" },
    };
    const recordsGet = vi.fn(async () => record);
    const result = await runCommand(get, stubBackend({ recordsGet }), testAuth(["data:read"]), {
      databaseId: "db_1",
      path: "/tasks/t_1/",
    });
    expect(result).toEqual(record);
    expect(recordsGet).toHaveBeenCalledWith(expect.anything(), { databaseId: "db_1", path: "tasks/t_1" });
  });

  it("allows larger watch snapshots without raising page or event limits", async () => {
    const watch = commandNamed("records_watch");
    const input = { databaseId: "db", collection: "tasks", limit: 1000 };
    expect(watch.input.parse(input)).toMatchObject(input);
    expect(watch.input.safeParse({ ...input, maxEvents: 101 }).success).toBe(false);
    expect(commandNamed("records_query").input.safeParse({ ...input, limit: 101 }).success).toBe(false);
    for (const limit of [0, -1, 1.5, 1001]) {
      await expect(runCommand(watch, stubBackend({}), testAuth(), { ...input, limit }))
        .rejects.toMatchObject({ code: "INVALID_QUERY" });
    }
  });

  it("pins custom OAuth destinations and requires the reviewed version of each grant", () => {
    const schema = commandNamed("connections_manage").input;
    const name = "files";
    const registration = {
      kind: "oauth2", host: "files.example.org", clientId: "client",
      authorizeUrl: "https://files.example.org/authorize", tokenUrl: "https://files.example.org/token",
    };
    const valid = (extra: object) => schema.safeParse({ name, action: "create", registration: { ...registration, ...extra } }).success;
    expect(valid({})).toBe(true);
    expect(valid({ userInfoUrl: "https://other.example.org/me" })).toBe(false);
    expect(valid({ tokenUrl: "https://other.example.org/token" })).toBe(false);
    expect(valid({ authorizeUrl: "http://files.example.org/login" })).toBe(false);
    expect(valid({ preset: "google" })).toBe(false);
    const grant = { name, action: "grant", api: "list", databaseId: "db_files", revision: "r" };
    expect(schema.safeParse(grant).success).toBe(false);
    expect(schema.safeParse({ ...grant, generation: "g" }).success).toBe(true);
    expect(schema.safeParse({ ...grant, generation: "g", secret: "unrelated" }).success).toBe(false);
    expect(schema.safeParse({ action: "discover", issuer: "https://auth.example.org" }).success).toBe(true);
    expect(schema.safeParse({ action: "discover" }).success).toBe(false);
    expect(schema.safeParse({ name: "cf", action: "create", preset: "cloudflare", authMode: "service" }).success).toBe(true);
    expect(schema.safeParse({ name: "cf", action: "create", preset: "cloudflare", authMode: "oauth2", clientId: "cid" }).success).toBe(true);
    expect(schema.safeParse({ name: "m2m", action: "create", registration: { kind: "oauth2", host: "api.example.org", clientId: "cid", grantType: "client_credentials", tokenUrl: "https://api.example.org/token" } }).success).toBe(true);
    expect(schema.safeParse({ name: "hdrs", action: "create", registration: { kind: "headers", host: "api.example.org", fields: ["X-API-Key", "X-Account-ID"] } }).success).toBe(true);
    expect(isCommandPermitted(testAuth(["*"]), commandNamed("connections_manage"))).toBe(false);
  });

  it("keeps org guidelines scoped and returns general styling guidance when the theme is unavailable", async () => {
    let reads = 0;
    const session = { id: "ses_test", name: "Review", status: "active" as const, agent: "Agent", createdAt: "", updatedAt: "" };
    const backend = stubBackend({
      orgThemeGet: async () => { reads++; throw new Error("Theme unavailable"); },
      thread: () => ({ start: async () => session, status: async () => session, end: async () => ({ ended: true }) }),
    });
    for (const scopes of [["sessions:write"], ["sessions:write", "org:read"]]) {
      const result = await runCommand(commandNamed("session_start"), backend, testAuth(scopes), { databaseId: "db" });
      expect(result).toEqual({ ...session, pageAuthoring: { guide: expect.stringContaining("org inspect theme") } });
      expect(reads).toBe(scopes.includes("org:read") ? 1 : 0);
    }
  });

  it("requires write permission for control and a single click target", async () => {
    const auth = testAuth(["sessions:write", "data:read"]);
    const click = commandNamed("view_click");
    const evaluate = commandNamed("view_eval");
    const base = { databaseId: "db" };
    expect(isCommandPermitted(auth, click)).toBe(false);
    expect(isCommandPermitted(auth, evaluate)).toBe(false);
    await expect(runCommand(commandNamed("view_open"), stubBackend({}), auth, { ...base, control: true }))
      .rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    expect(click.input.safeParse(base).success).toBe(false);
    expect(click.input.safeParse({ ...base, ref: "e1", selector: "#send" }).success).toBe(false);
    expect(click.input.safeParse({ ...base, ref: "e1" }).success).toBe(true);
    expect(click.input.safeParse({ ...base, selector: "#send" }).success).toBe(true);
    expect(evaluate.input.safeParse({ ...base, expression: " " }).success).toBe(false);
    expect(evaluate.input.safeParse({ ...base, expression: "x".repeat(16385) }).success).toBe(false);
    const script = { ...base, expression: "await Promise.resolve(42)" };
    expect(evaluate.input.parse(script)).toMatchObject({ timeoutMs: 20_000 });
    expect(evaluate.input.safeParse({ ...script, timeoutMs: 60_000 }).success).toBe(true);
    for (const timeoutMs of [0, 1.5, 60_001]) {
      expect(evaluate.input.safeParse({ ...script, timeoutMs }).success).toBe(false);
    }
  });

  it("accepts a target only when starting an edit and requires explicit text for updates", () => {
    const edit = commandNamed("view_edit").input;
    const valid = (input: object) => edit.safeParse({ databaseId: "db", ...input }).success;
    expect(valid({ action: "start", ref: "e7" })).toBe(true);
    expect(valid({ action: "start", selector: "#title" })).toBe(true);
    expect(valid({ action: "start", selector: "#title", ref: "e7" })).toBe(false);
    expect(valid({ action: "start", ref: "other" })).toBe(false);
    expect(valid({ action: "set", text: "", stream: true })).toBe(true);
    expect(valid({ action: "set", text: "Hi", ref: "e7" })).toBe(false);
    expect(valid({ action: "append" })).toBe(false);
    expect(valid({ action: "finish", text: "Hi" })).toBe(false);
    expect(valid({ action: "cancel" })).toBe(true);
  });

  it("requires a scoped session, a site path and one unambiguous pointing action", () => {
    const open = commandNamed("view_open");
    expect(isCommandPermitted(testAuth(["data:read"]), open)).toBe(false);
    expect(isCommandPermitted(testAuth(["sessions:write"]), open)).toBe(false);
    expect(isCommandPermitted(testAuth(["sessions:write", "data:read"]), open)).toBe(true);
    for (const route of ["//example.test", "/../other", "/%2e%2e/other", "/#fragment", "/?token", "/" + "文".repeat(60)]) {
      expect(open.input.safeParse({ databaseId: "db", route }).success).toBe(false);
    }
    const point = commandNamed("view_point").input;
    expect(point.safeParse({ databaseId: "db" }).success).toBe(false);
    expect(point.safeParse({ databaseId: "db", text: "here", top: 0 }).success).toBe(false);
    expect(point.safeParse({ databaseId: "db", top: 0 }).success).toBe(true);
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
      orgThemeSet: async (_auth, input) => {
        calls.push(input);
        return { appearance: "light" } as never;
      },
    });
    const manage = commandNamed("org_manage");
    const input = {
      action: "set_theme",
      theme: { appearance: "light" },
    };
    const malformed = { action: "set_theme" };

    const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: FlamingoError) => err);
    expect(await refusal(runCommand(manage, backend, testAuth(["org:read"]), input))).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    // A caller without the role is refused for that, whatever it sent.
    const member = { ...testAuth(), uid: "agt_member" };
    expect(await refusal(runCommand(manage, backend, member, malformed))).toMatchObject({ code: "FORBIDDEN_SCOPE" });
    const invalid = await refusal(runCommand(manage, backend, testAuth(), malformed));
    expect(invalid).toMatchObject({ code: "INVALID_QUERY", details: { issues: [{ path: ["theme"] }] } });
    expect((invalid as FlamingoError).message).toContain("theme: Provide 'theme'");
    expect(calls).toEqual([]);

    expect(await runCommand(manage, backend, testAuth(["org:manage"]), input)).toEqual({ appearance: "light" });
    expect(calls).toEqual([{ theme: { appearance: "light" } }]);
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
  });

  it("unifies rename, slug, move, and template updates under database_manage(action='update')", async () => {
    const calls: string[] = [];
    const backend = stubBackend({
      databaseRename: async (_auth, input) => {
        calls.push(`rename:${input.databaseId}:${input.name}`);
        return { id: input.databaseId, name: input.name } as never;
      },
      databaseSetSlug: async (_auth, input) => {
        calls.push(`slug:${input.databaseId}:${input.slug}`);
        return {
          id: input.databaseId,
          slug: input.slug,
          siteUrl: `https://acme.flamingo.test/${input.slug}/`,
        } as never;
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
      await runCommand(dbManage, backend, auth, { action: "update", databaseId: "db_1", slug: "ops-hub" }),
    ).toEqual({
      id: "db_1",
      slug: "ops-hub",
      siteUrl: "https://acme.flamingo.test/ops-hub/",
    });
    expect(
      await runCommand(dbManage, backend, auth, { action: "update", databaseId: "db_1", name: "Ops Hub", slug: "ops-hub-2" }),
    ).toEqual({
      id: "db_1",
      slug: "ops-hub-2",
      siteUrl: "https://acme.flamingo.test/ops-hub-2/",
    });
    // Rejects reserved, malformed, and bulk slug updates
    for (const badSlug of ["api", "sites", "-leading", "trailing-", "has_underscore"]) {
      await expect(
        runCommand(dbManage, backend, auth, { action: "update", databaseId: "db_1", slug: badSlug }),
      ).rejects.toMatchObject({ code: "INVALID_QUERY" });
    }
    await expect(
      runCommand(dbManage, backend, auth, { action: "update", databaseIds: ["db_1", "db_2"], slug: "bulk-slug" }),
    ).rejects.toMatchObject({ code: "INVALID_QUERY" });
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
    expect(calls).toEqual([
      "rename:db_1:Renamed",
      "slug:db_1:ops-hub",
      "rename:db_1:Ops Hub",
      "slug:db_1:ops-hub-2",
      "moveMany:db_1,db_2:fld_1",
      "template:db_1:Starter",
    ]);
  });

  it("dispatches combined name + slug updates atomically through backend.databaseUpdate when supported", async () => {
    const calls: Array<{ databaseId: string; name?: string; slug?: string }> = [];
    const backend = stubBackend({
      databaseUpdate: async (_auth, input) => {
        calls.push(input);
        return {
          id: input.databaseId,
          name: input.name ?? "Existing",
          slug: input.slug ?? "existing",
        } as never;
      },
    });
    const dbManage = commandNamed("database_manage");
    const auth = testAuth(["db:manage"]);

    expect(
      await runCommand(dbManage, backend, auth, {
        action: "update",
        databaseId: "db_1",
        name: "Ops Hub",
        slug: "  OPS-Hub  ",
      }),
    ).toEqual({
      id: "db_1",
      name: "Ops Hub",
      slug: "ops-hub",
    });
    expect(
      await runCommand(dbManage, backend, auth, { action: "update", databaseId: "db_1", name: "Only Name" }),
    ).toEqual({
      id: "db_1",
      name: "Only Name",
      slug: "existing",
    });
    expect(
      await runCommand(dbManage, backend, auth, { action: "update", databaseId: "db_1", slug: "only-slug" }),
    ).toEqual({
      id: "db_1",
      name: "Existing",
      slug: "only-slug",
    });
    expect(calls).toEqual([
      { databaseId: "db_1", name: "Ops Hub", slug: "ops-hub" },
      { databaseId: "db_1", name: "Only Name" },
      { databaseId: "db_1", slug: "only-slug" },
    ]);
  });

  it("requires every scope requirement, any one scope of each alternative, and nothing for docs", () => {
    const can = (name: string, scopes: string[]) => isCommandPermitted({ scopes }, findCommand(name)!);

    expect(can("org_inspect", ["org:read"])).toBe(true);
    expect(can("org_inspect", ["billing:read"])).toBe(true);
    expect(can("org_inspect", ["data:read"])).toBe(false);
    expect(can("inbox_read", ["org:read"])).toBe(true);
    expect(can("inbox_read", ["data:read"])).toBe(false);
    expect(can("inbox_manage", ["org:read"])).toBe(true);
    expect(can("inbox_manage", ["data:read"])).toBe(false);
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
    expect(can("pages_manage", ["data:read"])).toBe(true);
    expect(can("pages_manage", ["data:write"])).toBe(true);
    expect(can("pages_manage", ["org:read"])).toBe(false);
    expect(can("comments_manage", ["data:read"])).toBe(true);
    expect(can("comments_manage", ["data:write"])).toBe(true);
    expect(can("comments_manage", ["org:read"])).toBe(false);
    expect(can("apis_manage", ["data:read"])).toBe(true);
    expect(can("apis_manage", ["db:manage"])).toBe(true);
    expect(can("apis_fetch", ["data:write"])).toBe(true);
    expect(can("code_execute", ["data:read"])).toBe(true);
    expect(can("code_describe", ["data:read"])).toBe(true);
    expect(can("bindings_manage", ["data:read"])).toBe(true);
    expect(can("bindings_manage", ["db:manage"])).toBe(true);
    expect(can("sessions_manage", ["sessions:write"])).toBe(true);
    expect(can("docs_get", [])).toBe(true);
  });

  it("validates inbox_manage action payloads, kinds bounds, and href safety", () => {
    const manage = commandNamed("inbox_manage").input;
    expect(manage.safeParse({ action: "notify", title: "Review PR" }).success).toBe(true);
    expect(manage.safeParse({ action: "notify", title: "Bad link", href: "https://evil.example" }).success).toBe(false);
    expect(manage.safeParse({ action: "notify", title: "Bad link", href: "//evil.example" }).success).toBe(false);
    expect(manage.safeParse({ action: "notify", title: "Good link", href: "/databases/db_1?tab=rules" }).success).toBe(true);
    expect(manage.safeParse({ action: "notify" }).success).toBe(false);
    expect(manage.safeParse({ action: "star" }).success).toBe(false);
    expect(manage.safeParse({ action: "star", databaseId: "db_1" }).success).toBe(true);
    expect(manage.safeParse({ action: "mark_read" }).success).toBe(false);
    expect(manage.safeParse({ action: "mark_read", all: true }).success).toBe(true);
    expect(
      manage.safeParse({
        action: "mark_read",
        all: true,
        databaseId: "db_1",
        kinds: ["comment.mention", "comment.reply"],
      }).success,
    ).toBe(true);
    expect(manage.safeParse({ action: "mark_read", all: true, kinds: [] }).success).toBe(false);
    expect(manage.safeParse({ action: "mark_read", all: true, kinds: ["not.a.kind"] }).success).toBe(false);
    expect(
      manage.safeParse({
        action: "mark_read",
        all: true,
        kinds: Array.from({ length: 33 }, () => "notification"),
      }).success,
    ).toBe(false);
    expect(manage.safeParse({ action: "archive" }).success).toBe(false);
    expect(manage.safeParse({ action: "archive", allRead: true }).success).toBe(true);
    expect(
      manage.safeParse({
        action: "archive",
        allRead: true,
        databaseId: "db_1",
        kinds: ["pages.publish"],
      }).success,
    ).toBe(true);
    // Reject kinds when paired with eventId, without bulk flags, or on non-bulk actions
    expect(manage.safeParse({ action: "mark_read", eventId: "ev_1", kinds: ["notification"] }).success).toBe(false);
    expect(manage.safeParse({ action: "mark_read", all: true, eventId: "ev_1", kinds: ["notification"] }).success).toBe(false);
    expect(manage.safeParse({ action: "mark_read", kinds: ["notification"] }).success).toBe(false);
    expect(manage.safeParse({ action: "archive", eventId: "ev_1", kinds: ["notification"] }).success).toBe(false);
    expect(manage.safeParse({ action: "archive", allRead: true, eventId: "ev_1", kinds: ["notification"] }).success).toBe(false);
    expect(manage.safeParse({ action: "notify", title: "Hi", kinds: ["notification"] }).success).toBe(false);
    expect(manage.safeParse({ action: "star", databaseId: "db_1", kinds: ["notification"] }).success).toBe(false);
    expect(manage.safeParse({ action: "mute", databaseId: "db_1", kinds: ["notification"] }).success).toBe(false);
  });

  it("forwards databaseId and kinds on inbox_manage mark_read and archive", async () => {
    const inboxMarkRead = vi.fn(async () => ({ updated: 3, unreadCount: 1 }));
    const inboxArchive = vi.fn(async () => ({ updated: 2, unreadCount: 1 }));
    const backend = stubBackend({ inboxMarkRead, inboxArchive });
    const manage = commandNamed("inbox_manage");
    const auth = testAuth(["org:read"]);

    await expect(
      runCommand(manage, backend, auth, {
        action: "mark_read",
        all: true,
        databaseId: "db_1",
        kinds: ["comment.mention", "comment.reply"],
      }),
    ).resolves.toEqual({ updated: 3, unreadCount: 1 });
    expect(inboxMarkRead).toHaveBeenLastCalledWith(expect.anything(), {
      all: true,
      databaseId: "db_1",
      kinds: ["comment.mention", "comment.reply"],
    });

    await expect(
      runCommand(manage, backend, auth, {
        action: "mark_read",
        upToSeq: 42,
        databaseId: "db_2",
        kinds: ["pages.publish"],
      }),
    ).resolves.toEqual({ updated: 3, unreadCount: 1 });
    expect(inboxMarkRead).toHaveBeenLastCalledWith(expect.anything(), {
      upToSeq: 42,
      databaseId: "db_2",
      kinds: ["pages.publish"],
    });

    await expect(
      runCommand(manage, backend, auth, {
        action: "archive",
        allRead: true,
        databaseId: "db_1",
        kinds: ["comment.mention", "comment.resolve"],
      }),
    ).resolves.toEqual({ updated: 2, unreadCount: 1 });
    expect(inboxArchive).toHaveBeenLastCalledWith(expect.anything(), {
      allRead: true,
      databaseId: "db_1",
      kinds: ["comment.mention", "comment.resolve"],
    });
  });

  it("marks non-idempotent write commands with idempotentHint: false and documents idempotencyKey retry safety", () => {
    for (const name of [
      "records_mutate",
      "rules_manage",
      "pages_manage",
      "comments_manage",
      "apis_manage",
      "sessions_manage",
      "database_manage",
      "assets_write",
      "inbox_manage",
      "connections_manage",
      "code_execute",
    ] as const) {
      expect(commandNamed(name).annotations.idempotentHint, `${name} should not claim idempotentHint: true`).toBe(false);
    }

    for (const name of ["records_mutate", "rules_manage"] as const) {
      const desc = commandNamed(name).description;
      expect(desc).toContain("idempotencyKey");
      expect(desc.toLowerCase()).toContain("stable");
      expect(desc.toLowerCase()).toContain("retr");
    }
  });
});

describe("organization teams", () => {
  const manage = commandNamed("teams_manage");
  const backend = stubBackend({
    assertOrgAdmin: async (auth) => {
      if (!auth.member?.roles.includes("admin")) throw new FlamingoError("FORBIDDEN_SCOPE", "Admin required.");
    },
    teamsList: async () => [],
    team: () => ({
      get: vi.fn(), update: vi.fn(), delete: vi.fn(), removeMember: vi.fn(), setMemberRole: vi.fn(),
      addMember: async (userId, role) => ({ userId, role, addedAt: "2026-01-01T00:00:00.000Z" }),
    }),
  });

  it("requires org:manage and admin for writes and org:read for discovery", async () => {
    const add = { action: "add_member", teamId: "tm_1", userId: "usr_1" };
    const member = testAuth(["org:manage"]);
    member.member!.roles = ["member"];
    for (const auth of [testAuth(["org:read"]), member]) {
      await expect(runCommand(manage, backend, auth, add)).rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
    }
    await expect(runCommand(manage, backend, testAuth(["org:manage"]), add))
      .resolves.toMatchObject({ userId: "usr_1", role: "member" });
    const inspect = commandNamed("org_inspect");
    await expect(runCommand(inspect, backend, testAuth(["org:read"]), { section: "teams" })).resolves.toEqual([]);
    await expect(runCommand(inspect, backend, testAuth(["billing:read"]), { section: "teams" }))
      .rejects.toMatchObject({ code: "FORBIDDEN_SCOPE" });
  });

  it("validates slugs, membership changes and partial updates without resetting omitted fields", () => {
    for (const slug of ["x", "BAD", "team_", "-team", "team-", "a".repeat(49)]) {
      expect(manage.input.safeParse({ action: "create", name: "Team", slug }).success).toBe(false);
    }
    const update = { action: "update", teamId: "tm_1", slug: "test-42" };
    expect(manage.input.parse(update)).toEqual(update);
    expect(manage.input.safeParse({ action: "update", teamId: "tm_1" }).success).toBe(false);
    expect(manage.input.safeParse({ action: "set_member_role", teamId: "tm_1", userId: "usr_1" }).success).toBe(false);
    expect(manage.input.safeParse({ action: "remove_member", teamId: "tm_1" }).success).toBe(false);
  });

  it("preserves simulated team information and role targets", () => {
    const auth = { uid: "usr_1", teams: ["design"], teamLeads: ["engineering"], isGuest: true };
    expect(commandNamed("rules_inspect").input.parse({
      action: "test", databaseId: "db_1", method: "get", path: "notes/a", auth,
    })).toMatchObject({ auth });
    const grant = { action: "set_roles", databaseId: "db_1", principalId: "team:engineering", roles: ["editor"] };
    expect(commandNamed("rules_manage").input.parse(grant)).toEqual(grant);
  });
});

describe("pages_manage", () => {
  const manage = commandNamed("pages_manage");
  const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: FlamingoError) => err);

  it("enforces data:read for list/get and data:write for create/update/delete before input validation", async () => {
    const pagesManage = vi.fn(async (_auth, input) => ({ action: input.action, databaseId: input.databaseId }) as never);
    const backend = stubBackend({ pagesManage });

    expect(
      await runCommand(manage, backend, testAuth(["data:read"]), { databaseId: "db_1", action: "list" }),
    ).toEqual({ action: "list", databaseId: "db_1" });
    expect(
      await runCommand(manage, backend, testAuth(["data:read"]), { databaseId: "db_1", action: "get", route: "/" }),
    ).toEqual({ action: "get", databaseId: "db_1" });

    // data:read cannot run write actions, even with incomplete input
    for (const action of ["create", "update", "delete"] as const) {
      expect(await refusal(runCommand(manage, backend, testAuth(["data:read"]), { databaseId: "db_1", action }))).toMatchObject({
        code: "FORBIDDEN_SCOPE",
      });
    }

    // data:write cannot run read actions
    for (const action of ["list", "get"] as const) {
      expect(await refusal(runCommand(manage, backend, testAuth(["data:write"]), { databaseId: "db_1", action }))).toMatchObject({
        code: "FORBIDDEN_SCOPE",
      });
    }

    expect(
      await runCommand(manage, backend, testAuth(["data:write"]), {
        databaseId: "db_1",
        action: "delete",
        id: "pg_1",
      }),
    ).toEqual({ action: "delete", databaseId: "db_1" });
    expect(pagesManage).toHaveBeenCalledTimes(3);
  });

  it("validates locators, content constraints, and update patches across all 5 actions", () => {
    const valid = (input: object) => manage.input.safeParse({ databaseId: "db_1", ...input }).success;

    // list
    expect(valid({ action: "list" })).toBe(true);

    // get & delete require at least one locator and reject null slug / slash in id
    for (const action of ["get", "delete"] as const) {
      expect(valid({ action })).toBe(false);
      expect(valid({ action, slug: null })).toBe(false);
      expect(valid({ action, id: "pg_1/nested" })).toBe(false);
      expect(valid({ action, id: "pg_1" })).toBe(true);
      expect(valid({ action, route: "/dashboard" })).toBe(true);
      expect(valid({ action, slug: "dashboard" })).toBe(true);
    }

    // create requires (body XOR assetId) and at least one of (title | slug | route)
    expect(valid({ action: "create", title: "Home", body: "<h1>Hi</h1>" })).toBe(true);
    expect(valid({ action: "create", slug: "pricing", body: "<h1>Pricing</h1>" })).toBe(true);
    expect(valid({ action: "create", route: "/", assetId: "ast_1" })).toBe(true);
    expect(valid({ action: "create", route: "/empty.css", body: "" })).toBe(true);
    expect(valid({ action: "create", route: "/" })).toBe(false); // missing body & assetId
    expect(valid({ action: "create", route: "/", body: "<h1>Hi</h1>", assetId: "ast_1" })).toBe(false); // both
    expect(valid({ action: "create", body: "<h1>Hi</h1>" })).toBe(false); // missing title/slug/route
    expect(valid({ action: "create", title: null, route: "/", body: "<h1>Hi</h1>" })).toBe(false);
    expect(valid({ action: "create", slug: null, route: "/", body: "<h1>Hi</h1>" })).toBe(false);

    // update requires a locator (id | targetRoute | targetSlug), at least one field, and body XOR assetId
    expect(valid({ action: "update", title: "New Title" })).toBe(false); // missing locator
    expect(valid({ action: "update", id: "pg_1" })).toBe(false); // no fields to update
    expect(valid({ action: "update", id: "pg_1", body: "<p>a</p>", assetId: "ast_1" })).toBe(false); // both
    expect(valid({ action: "update", id: "pg_1", title: "Renamed", slug: "new-slug" })).toBe(true);
    expect(valid({ action: "update", targetRoute: "/old", title: null, slug: null })).toBe(true);
    expect(valid({ action: "update", targetSlug: "old-slug", assetId: "ast_2", theme: "flamingo", hideChrome: true })).toBe(true);
  });

  it("forwards normalized action payloads to backend.pagesManage", async () => {
    const calls: unknown[] = [];
    const pagesManage = vi.fn(async (_auth, input) => {
      calls.push(input);
      return { ok: true } as never;
    });
    const backend = stubBackend({ pagesManage });
    const auth = testAuth(["data:read", "data:write"]);

    await runCommand(manage, backend, auth, { databaseId: "db_1", action: "list" });
    await runCommand(manage, backend, auth, { databaseId: "db_1", action: "get", slug: "sales" });
    await runCommand(manage, backend, auth, {
      databaseId: "db_1",
      action: "create",
      title: "Sales Board",
      body: "<h1>Sales</h1>",
      spaFallback: true,
      hideChrome: false,
      theme: "inherit",
      ignoreHtmlErrors: true,
    });
    await runCommand(manage, backend, auth, {
      databaseId: "db_1",
      action: "update",
      targetSlug: "sales-board",
      title: "Revenue Board",
      slug: "revenue-board",
      ifVersion: 2,
    });
    await runCommand(manage, backend, auth, {
      databaseId: "db_1",
      action: "delete",
      route: "/revenue-board",
    });

    expect(calls).toEqual([
      { databaseId: "db_1", action: "list" },
      { databaseId: "db_1", action: "get", slug: "sales" },
      {
        databaseId: "db_1",
        action: "create",
        title: "Sales Board",
        body: "<h1>Sales</h1>",
        spaFallback: true,
        hideChrome: false,
        theme: "inherit",
        ignoreHtmlErrors: true,
      },
      {
        databaseId: "db_1",
        action: "update",
        targetSlug: "sales-board",
        title: "Revenue Board",
        slug: "revenue-board",
        ifVersion: 2,
      },
      { databaseId: "db_1", action: "delete", route: "/revenue-board" },
    ]);
  });
});

describe("comments_manage", () => {
  const manage = commandNamed("comments_manage");
  const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: FlamingoError) => err);

  it("enforces data:read for list/get and data:write for create/reply/resolve/reopen/delete before input validation", async () => {
    const commentsManage = vi.fn(async (_auth, input) => ({ action: input.action, databaseId: input.databaseId }) as never);
    const backend = stubBackend({ commentsManage });

    expect(
      await runCommand(manage, backend, testAuth(["data:read"]), { databaseId: "db_1", action: "list" }),
    ).toEqual({ action: "list", databaseId: "db_1" });
    expect(
      await runCommand(manage, backend, testAuth(["data:read"]), { databaseId: "db_1", action: "get", threadId: "thr_1" }),
    ).toEqual({ action: "get", databaseId: "db_1" });

    // data:read cannot run write actions, even with incomplete input
    for (const action of ["create", "reply", "resolve", "reopen", "delete"] as const) {
      expect(await refusal(runCommand(manage, backend, testAuth(["data:read"]), { databaseId: "db_1", action }))).toMatchObject({
        code: "FORBIDDEN_SCOPE",
      });
    }

    // data:write cannot run read actions
    for (const action of ["list", "get"] as const) {
      expect(await refusal(runCommand(manage, backend, testAuth(["data:write"]), { databaseId: "db_1", action }))).toMatchObject({
        code: "FORBIDDEN_SCOPE",
      });
    }

    expect(
      await runCommand(manage, backend, testAuth(["data:write"]), {
        databaseId: "db_1",
        action: "resolve",
        threadId: "thr_1",
      }),
    ).toEqual({ action: "resolve", databaseId: "db_1" });
    expect(commentsManage).toHaveBeenCalledTimes(3);
  });

  it("validates threadId/replyId, body bounds, routes, mentions, and limits across all 7 actions", () => {
    const valid = (input: object) => manage.input.safeParse({ databaseId: "db_1", ...input }).success;

    // list
    expect(valid({ action: "list" })).toBe(true);
    expect(valid({ action: "list", route: "/dashboard", status: "all", mention: "@claude", limit: 25 })).toBe(true);
    expect(valid({ action: "list", limit: 0 })).toBe(false);
    expect(valid({ action: "list", limit: 101 })).toBe(false);
    expect(valid({ action: "list", mention: "@@@" })).toBe(false);
    expect(valid({ action: "list", route: "/../secret" })).toBe(false);
    expect(valid({ action: "list", route: "/a//b" })).toBe(false);
    expect(valid({ action: "list", route: "/a?x=1" })).toBe(false);

    // get / resolve / reopen / delete require threadId without '/'
    for (const action of ["get", "resolve", "reopen", "delete"] as const) {
      expect(valid({ action })).toBe(false);
      expect(valid({ action, threadId: "thr_1/replies" })).toBe(false);
      expect(valid({ action, threadId: ".." })).toBe(false);
      expect(valid({ action, threadId: "   " })).toBe(false);
      expect(valid({ action, threadId: "thr_1" })).toBe(true);
    }

    // delete with replyId
    expect(valid({ action: "delete", threadId: "thr_1", replyId: "rep_1" })).toBe(true);
    expect(valid({ action: "delete", threadId: "thr_1", replyId: "rep/1" })).toBe(false);

    // create requires non-empty body <= 10,000 chars and safe optional route
    expect(valid({ action: "create" })).toBe(false);
    expect(valid({ action: "create", body: "   " })).toBe(false);
    expect(valid({ action: "create", body: "x".repeat(10_001) })).toBe(false);
    expect(valid({ action: "create", body: "Looks great!" })).toBe(true);
    expect(valid({ action: "create", route: "/pricing", body: "Check copy", quote: "Free tier" })).toBe(true);
    expect(valid({ action: "create", route: "/%2e%2e/etc", body: "Nope" })).toBe(false);

    // reply requires threadId and non-empty body <= 10,000 chars
    expect(valid({ action: "reply", body: "Hi" })).toBe(false);
    expect(valid({ action: "reply", threadId: "thr_1" })).toBe(false);
    expect(valid({ action: "reply", threadId: "thr_1", body: "  " })).toBe(false);
    expect(valid({ action: "reply", threadId: "thr_1", body: "On it!" })).toBe(true);
  });

  it("forwards normalized action payloads to backend.commentsManage", async () => {
    const calls: unknown[] = [];
    const commentsManage = vi.fn(async (_auth, input) => {
      calls.push(input);
      return { ok: true } as never;
    });
    const backend = stubBackend({ commentsManage });
    const auth = testAuth(["data:read", "data:write"]);

    await runCommand(manage, backend, auth, {
      databaseId: "db_1",
      action: "list",
      route: "/pricing",
      status: "open",
      mention: "@claude",
      limit: 10,
    });
    await runCommand(manage, backend, auth, { databaseId: "db_1", action: "get", threadId: "thr_1" });
    await runCommand(manage, backend, auth, {
      databaseId: "db_1",
      action: "create",
      route: "/pricing",
      body: "  Check pricing table  ",
      quote: "  Starter plan  ",
    });
    await runCommand(manage, backend, auth, {
      databaseId: "db_1",
      action: "reply",
      threadId: "thr_1",
      body: "  Updated!  ",
    });
    await runCommand(manage, backend, auth, { databaseId: "db_1", action: "resolve", threadId: "thr_1" });
    await runCommand(manage, backend, auth, { databaseId: "db_1", action: "reopen", threadId: "thr_1" });
    await runCommand(manage, backend, auth, {
      databaseId: "db_1",
      action: "delete",
      threadId: "thr_1",
      replyId: "rep_1",
    });

    expect(calls).toEqual([
      { databaseId: "db_1", action: "list", route: "/pricing", status: "open", mention: "@claude", limit: 10 },
      { databaseId: "db_1", action: "get", threadId: "thr_1" },
      { databaseId: "db_1", action: "create", route: "/pricing", body: "Check pricing table", quote: "Starter plan" },
      { databaseId: "db_1", action: "reply", threadId: "thr_1", body: "Updated!" },
      { databaseId: "db_1", action: "resolve", threadId: "thr_1" },
      { databaseId: "db_1", action: "reopen", threadId: "thr_1" },
      { databaseId: "db_1", action: "delete", threadId: "thr_1", replyId: "rep_1" },
    ]);
  });
});
