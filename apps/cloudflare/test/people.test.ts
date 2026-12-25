import { runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { createId, doNames, type AuthContext, type RecordEnvelope } from "@flamingo/protocol";
import { SiteDatabaseCapability } from "../src/rpc-gateway.ts";
import { failure, setup } from "./code-setup.ts";
import { env } from "./env.ts";

describe("people in a site's data", () => {
  let site: Awaited<ReturnType<typeof setup>>;
  const org = () => env.ORG_DO.getByName(doNames.org(site.owner.orgId));
  const pageOf = (auth: AuthContext) => new SiteDatabaseCapability(env, auth, site.databaseId, undefined, () => auth);
  const create = async (data: Record<string, unknown>, auth = site.owner) =>
    (await site.dbStub.createRecord(auth, "tasks", data)) as unknown as RecordEnvelope;

  beforeEach(async () => {
    site = await setup("people", { owner: "Olive Owner", member: "Max Member" });
  });

  it("names a person itself, whatever the writer calls them", async () => {
    const { data } = await create({
      assignee: { $user: site.member.uid, name: "The Boss", admin: true },
      reviewers: [{ $user: "caller" }],
    });
    expect(data.assignee).toEqual({ $user: site.member.uid, name: "Max Member" });
    expect(data.reviewers).toEqual([{ $user: site.owner.uid, name: "Olive Owner" }]);
  });

  it("refuses someone who is not in the organization, and says where to find who is", async () => {
    const stranger = createId("user");
    const refused = await failure(create({ assignee: { $user: stranger } }));
    expect(refused).toMatchObject({ code: "NOT_FOUND", details: { userId: stranger } });
    expect(refused.hint).toContain("db.people()");
  });

  it("finds records by person", async () => {
    await create({ title: "Mine", assignee: { $user: site.member.uid } });
    await create({ title: "Not mine", assignee: { $user: site.owner.uid } });
    const query = async (assignee: unknown) => {
      const { records } = await site.dbStub.queryRecords(site.owner, { collection: "tasks", where: { assignee } } as never);
      return (records as unknown as RecordEnvelope[]).map(({ data }) => data.title);
    };
    expect(await query({ $user: site.member.uid })).toEqual(["Mine"]);
    expect(await query({ $eq: { $user: site.member.uid, name: "Whoever" } })).toEqual(["Mine"]);
  });

  it("keeps someone who has left in the records that name them", async () => {
    const task = await create({ title: "Old", assignee: { $user: site.member.uid }, watchers: [] });
    await runInDurableObject(org(), (_do, state) => void state.storage.sql.exec("DELETE FROM _org_members WHERE user_id = ?", site.member.uid));
    const renamed = (await site.dbStub.updateRecord(site.owner, task.path, { title: "Renamed" })) as unknown as RecordEnvelope;
    expect(renamed.data.assignee).toEqual({ $user: site.member.uid, name: "Max Member" });
    expect((await failure(create({ assignee: { $user: site.member.uid } }))).code).toBe("NOT_FOUND");
  });

  it("tells pages who is in the organization: ids and names, nothing else", async () => {
    const quiet = createId("user");
    await env.USER_DO.getByName(doNames.user(quiet)).upsertUser({ userId: quiet, email: "quinn@example.com" });
    await org().recordMember({ userId: quiet, roles: ["member"] });
    // By name, and of an address only the part before the @.
    expect(await pageOf({ ...site.member, scopes: ["org:read"] }).people()).toEqual([
      { id: site.member.uid, name: "Max Member" },
      { id: site.owner.uid, name: "Olive Owner" },
      { id: quiet, name: "quinn" },
    ]);
  });

  it("does not tell guests, nor who may not read the organization", async () => {
    const guest: AuthContext = { ...site.member, scopes: ["org:read", "data:read"], isGuest: true };
    expect((await failure(pageOf(guest).people())).code).toBe("FORBIDDEN_SCOPE");
    expect((await failure(pageOf(site.reader).people())).code).toBe("FORBIDDEN_SCOPE");
  });

  it("follows a new name, and keeps the known one when a sign-in gives none", async () => {
    await org().recordMember({ userId: site.member.uid!, roles: ["member"], name: "Max Newname" });
    await org().recordMember({ userId: site.member.uid!, roles: ["admin"] });
    expect(await org().people([site.member.uid!])).toEqual([{ id: site.member.uid, name: "Max Newname" }]);
  });
});
