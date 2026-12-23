import { expect } from "@playwright/test";
import { test } from "./support/fixtures.ts";
import { bootstrapOrg, createDatabase, query } from "./support/flamingo.ts";

/**
 * `code_execute` code's `env.DB` is a page's: the caller's database, through the same capability,
 * so the same checks apply (scopes, Security Rules, no `flamingo:` writes) and failures reach the
 * code as `FlamingoError`s it can catch.
 */

const RULES = `match /notes/{note} {
  allow read, write: if request.auth != null;
}`;

test("code_execute's env.DB is the caller's database, as a page's is", async ({ flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Code env.DB");
  const databaseId = await createDatabase(org, "notes");
  await org.mcp.call("rules_manage", { action: "apply", siteId: databaseId, bundle: { rules: RULES, indexes: [] } });

  // code_describe lists DB with the caller and the bindings.
  const described = await org.mcp.call<Array<{ name: string }>>("code_describe", { databaseId });
  expect(described.map((e) => e.name)).toEqual(["CALLER", "DB"]);

  // The agent writes and reads through env.DB, as itself; flamingo: stays out of reach even for an owner.
  const run = await org.mcp.call<{ result: unknown }>("code_execute", {
    databaseId,
    code: `export default async function (env: any) {
      const created = await env.DB.create("notes", { text: "hi" }, { id: "n1" });
      await env.DB.update(created.path, { text: "hello" });
      await env.DB.batch([{ op: "create", collection: "notes", id: "n2", data: { text: "two" } }]);
      const { records } = await env.DB.query({ collection: "notes" });
      const note = await env.DB.get("notes/n1");
      const page = await env.DB.create("flamingo:pages", { route: "/", body: "x" }).then(
        () => "wrote",
        (err: any) => [err.name, err.code],
      );
      return { texts: records.map((r: any) => r.data.text).sort(), createdBy: note.createdBy, caller: env.CALLER.principalType, page };
    }`,
  });
  expect(run.result).toEqual({
    texts: ["hello", "two"],
    createdBy: expect.objectContaining({ actorType: "agent" }),
    caller: "agent",
    page: ["FlamingoError", "FORBIDDEN_SCOPE"],
  });
  // What the code wrote is there for everyone else.
  const { records } = await query(org, databaseId, { collection: "notes" });
  expect(records.map((r) => r.data.text).sort()).toEqual(["hello", "two"]);

  // An error the code lets through fails the run with Flamingo's own code.
  const uncaught = await org.mcp.fails("code_execute", {
    siteId: databaseId,
    code: `export default (env: any) => env.DB.delete("flamingo:bindings/X")`,
  });
  expect(uncaught.code).toBe("FORBIDDEN_SCOPE");
});

test("code_execute's env.DB holds the caller's scopes: a read-only agent reads but cannot write", async ({ flamingo }) => {
  const org = await bootstrapOrg(flamingo.url, "Code env.DB read-only");
  const databaseId = await createDatabase(org, "notes");
  const readOnly = await org.mcpWithScopes(["data:read"]);
  const run = await readOnly.call<{ result: unknown }>("code_execute", {
    databaseId,
    code: `export default async function (env: any) {
      const { records } = await env.DB.query({ collection: "notes" });
      const write = await env.DB.create("notes", { text: "no" }).then(() => "wrote", (err: any) => [err.name, err.code]);
      return { read: records.length, write };
    }`,
  });
  expect(run.result).toEqual({ read: 0, write: ["FlamingoError", "FORBIDDEN_SCOPE"] });
});
