import { doNames } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import { currentMembership, orgMemberOnly, resolveAuthFromBouncerSession } from "../../auth.ts";
import { assertDatabaseOwner } from "../../site-catalog.ts";
import { requireApiSession } from "../shared.ts";

export async function requireConsoleDbOwner(
  request: Request,
  env: Env,
  databaseId: string,
  action = "manage database access",
) {
  const session = await requireApiSession(request, env, action);
  const auth = await resolveAuthFromBouncerSession(env, session, { databaseId });
  const caller = orgMemberOnly(await currentMembership(env, auth));
  await assertDatabaseOwner(env, caller, databaseId, action);
  return {
    session,
    auth: caller,
    org: env.ORG_DO.getByName(doNames.org(session.orgId)),
    db: env.DATABASE_DO.getByName(doNames.site(session.orgId, databaseId)),
  };
}
