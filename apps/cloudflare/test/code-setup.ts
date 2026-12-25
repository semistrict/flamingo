import { env } from "./env.ts";
import { createId, doNames, toFlamingoError, type AuthContext, type FlamingoError, type RecordEnvelope } from "@flamingo/protocol";
import { buildFlamingoBackend } from "../src/backend.ts";

const ORIGIN = "https://flamingo.test";

/** A fresh org and database with an owner and a member (both org members), for code_execute tests. */
export async function setup(label: string, names: { owner: string; member: string } = { owner: "Owner", member: "Member" }) {
  const orgId = createId("org");
  const ownerId = createId("user");
  const memberId = createId("user");
  const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
  await orgStub.initOrg({ orgId, name: `Org ${label}`, opsLimit: 100_000 });
  for (const [principalId, name] of [[ownerId, names.owner], [memberId, names.member]] as const) {
    await orgStub.recordMember({ userId: principalId, roles: ["member"], name });
    await env.MEMBER_DO.getByName(doNames.member(orgId, principalId)).upsertMember({
      orgId,
      principalId,
      principalType: "user",
      roles: ["member"],
      siteGrants: ["*"],
    });
  }
  const { id: databaseId } = await orgStub.createDatabase({ name: `code-${label}`, ownerId });
  const authFor = (uid: string, scopes: string[]): AuthContext => ({
    orgId,
    principalType: "user",
    uid,
    issuer: null,
    member: { id: `mem_${orgId}:${uid}`, roles: ["member"], siteGrants: ["*"] },
    siteRoles: [],
    agent: null,
    session: null,
    claims: { name: uid === ownerId ? names.owner : names.member },
    scopes,
  });
  const dbStub = env.DATABASE_DO.getByName(doNames.site(orgId, databaseId));
  return {
    databaseId,
    dbStub,
    backend: buildFlamingoBackend(env, ORIGIN),
    owner: authFor(ownerId, ["*"]),
    member: authFor(memberId, ["data:read", "data:write"]),
    reader: authFor(memberId, ["data:read"]),
    readDoc: async (path: string) => (await dbStub.getRecord(authFor(ownerId, ["*"]), path)) as unknown as RecordEnvelope | null,
  };
}

/** The FlamingoError `promise` fails with. */
export async function failure(promise: Promise<unknown>): Promise<FlamingoError> {
  try {
    await promise;
  } catch (err) {
    return toFlamingoError(err);
  }
  throw new Error("expected the call to fail");
}
