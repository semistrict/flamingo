import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { doNames } from "@flamingo/protocol";
import { clearBouncerIdentityCaches, provisionBouncerIdentity } from "../src/bouncer/identity.ts";
import type { FlamingoSession } from "../src/bouncer/types.ts";
import type { Env } from "../src/env.ts";
import { deriveOrgId, deriveUserId } from "../src/identity-ids.ts";
import { env } from "./env.ts";
import { APP_ORIGIN, BOUNCER_ISSUER, fakeBouncer } from "./fake-bouncer.ts";

/** An environment whose organizations and users cannot be reached: only a known member gets by. */
const memberOnlyEnv = new Proxy(env, {
  get(target, name, receiver) {
    if (name === "ORG_DO" || name === "USER_DO") {
      return { getByName: () => { throw new Error(`${name} asked`); } };
    }
    return Reflect.get(target, name, receiver) as unknown;
  },
}) as Env;

async function identity(): Promise<FlamingoSession> {
  const id = crypto.randomUUID().slice(0, 8);
  return {
    userId: await deriveUserId(BOUNCER_ISSUER, `sub_${id}`),
    orgId: await deriveOrgId(BOUNCER_ISSUER, `org|org_${id}`),
    issuer: BOUNCER_ISSUER,
    bouncerSub: `sub_${id}`,
    name: "Known User",
    username: null,
    roles: ["member"],
    permissions: [],
    bouncerOrgId: `org_${id}`,
    orgName: "Known Org",
    orgSlug: `known-${id}`,
    appAdmin: false,
    sessionId: null,
    impersonating: null,
    temporary: false,
    temporaryExpiresAt: null,
  };
}

describe("provisioning a member in an isolate that has not seen it", () => {
  let restore: () => void;
  const provisionCold = (session: FlamingoSession, inEnv: Env = env) => {
    clearBouncerIdentityCaches();
    return provisionBouncerIdentity(inEnv, session, APP_ORIGIN);
  };
  const memberOf = (session: FlamingoSession) =>
    env.MEMBER_DO.getByName(doNames.member(session.orgId, session.userId));

  beforeEach(() => {
    fakeBouncer.reset();
    restore = fakeBouncer.install();
  });
  afterEach(() => {
    restore();
    clearBouncerIdentityCaches();
  });

  it("writes nothing and asks neither the organization, the user nor Bouncer about a known member", async () => {
    const session = await identity();
    await expect(provisionCold(session, memberOnlyEnv)).rejects.toThrow("asked");
    await provisionCold(session);
    const before = await memberOf(session).getMember();
    await provisionCold(session, memberOnlyEnv);
    // An identity that does not say the name says nothing new.
    await provisionCold({ ...session, name: null }, memberOnlyEnv);
    expect(await memberOf(session).getMember()).toEqual(before);
    expect(fakeBouncer.apiCalls).toHaveLength(0);
  });

  it("provisions again when the identity says something new", async () => {
    const session = await identity();
    await provisionCold(session);
    const promoted = { ...session, roles: ["admin"] };
    await provisionCold(promoted);
    expect((await memberOf(session).getMember())?.roles).toEqual(["admin"]);
    await provisionCold(promoted, memberOnlyEnv);
    await expect(provisionCold({ ...promoted, name: "Renamed User" }, memberOnlyEnv)).rejects.toThrow("asked");
  });

  it("follows what Bouncer calls the organization, and keeps the name when an identity leaves it out", async () => {
    const session = await identity();
    const nameOf = async () => (await env.ORG_DO.getByName(doNames.org(session.orgId)).initOrg({ orgId: session.orgId, name: "?" })).name;
    await provisionCold({ ...session, orgName: null });
    expect(await nameOf()).toBe("Known User's Workspace");
    await provisionCold(session);
    expect(await nameOf()).toBe("Known Org");
    await provisionCold({ ...session, orgName: null }, memberOnlyEnv);
    expect(await nameOf()).toBe("Known Org");
  });

  it("lists the members in their organization", async () => {
    const session = await identity();
    const org = env.ORG_DO.getByName(doNames.org(session.orgId));
    await provisionCold(session);
    await provisionCold({ ...session, roles: ["admin"] });
    expect(await org.listKnownMembers()).toEqual([{ userId: session.userId, roles: ["admin"] }]);
  });

  it("provisions again after someone else wrote the member", async () => {
    const session = await identity();
    await provisionCold(session);
    await memberOf(session).upsertMember({
      orgId: session.orgId,
      principalId: session.userId,
      principalType: "user",
      roles: ["viewer"],
    });
    await provisionCold(session);
    expect((await memberOf(session).getMember())?.roles).toEqual(["member"]);
  });

  it("asks Bouncer for the organization's slug again until it says", async () => {
    const session = { ...(await identity()), orgSlug: null };
    const path = `/api/v1/orgs/${session.bouncerOrgId}`;
    fakeBouncer.onApi("GET", path, () => new Response("down", { status: 503 }));
    await provisionCold(session);
    await expect(provisionCold(session, memberOnlyEnv)).rejects.toThrow("asked");
    fakeBouncer.onApi("GET", path, () => Response.json({ object: "organization", id: session.bouncerOrgId, slug: "late-slug" }));
    await provisionCold(session);
    expect(await env.ORG_DO.getByName(doNames.org(session.orgId)).getOrgSlug()).toBe("late-slug");
    await provisionCold(session, memberOnlyEnv);
  });
});
