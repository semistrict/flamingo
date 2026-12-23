import { describe, expect, it } from "vitest";
import { failure, setup } from "./code-setup.ts";

describe("database roles: owner is the one role that manages a database", () => {
  it("makes whoever creates a database its owner", async () => {
    const t = await setup("roles-creator");
    expect(await t.dbStub.getPrincipalRoles(t.owner.uid!)).toEqual(["owner"]);
  });

  it("requires another explicit owner before an ordinary owner can step down", async () => {
    const { dbStub, owner, member } = await setup("last-owner");
    expect((await failure(dbStub.setPrincipalRoles(owner, owner.uid!, ["editor"]))).code).toBe("FORBIDDEN_SCOPE");
    expect(await dbStub.getPrincipalRoles(owner.uid!)).toEqual(["owner"]);
    await dbStub.setPrincipalRoles(owner, member.uid!, ["owner"]);
    await dbStub.setPrincipalRoles(owner, owner.uid!, []);
    expect(await dbStub.getPrincipalRoles(owner.uid!)).toEqual([]);
    expect(await dbStub.getPrincipalRoles(member.uid!)).toEqual(["owner"]);
  });

  it("refuses to grant 'developer', which no longer exists", async () => {
    const t = await setup("roles-refuse");
    const err = await failure(t.dbStub.setPrincipalRoles(t.owner, t.member.uid!, ["developer"]));
    expect(err.code).toBe("INVALID_QUERY");
    expect(err.hint).toContain("'owner'");
    expect(await t.dbStub.getPrincipalRoles(t.member.uid!)).toEqual([]);
  });
});
