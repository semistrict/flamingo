import { doNames, FlamingoError, type AuthContext, type Person } from "@flamingo/protocol";
import { extractUserMarkers, mapUserMarkers } from "@flamingo/core";
import type { DatabaseWritesDependencies, DatabaseWritesMeta } from "./types.ts";

/** In place of a user ID: whoever makes the write. */
const CALLER = "caller";

/**
 * The document with every person (`$user`) in it checked and named: each belongs to the organization,
 * and carries the name Flamingo knows them by, whatever the writer called them. Those `existing`
 * already names stay as they are, so that nobody's leaving gets in the way of a record about them.
 */
export async function resolveUsersForWrite(
  deps: Pick<DatabaseWritesDependencies, "env">,
  meta: DatabaseWritesMeta,
  hydrated: AuthContext,
  data: Record<string, unknown>,
  existing: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> {
  const named = extractUserMarkers(data).map(({ $user }) => idOf($user, hydrated));
  if (named.length === 0) return data;

  const names = new Map(extractUserMarkers(existing).map(({ $user, name }) => [$user, name]));
  const added = [...new Set(named)].filter((id) => !names.has(id));
  if (added.length > 0) {
    for (const { id, name } of await findPeople(deps, meta, added)) names.set(id, name);
  }
  return mapUserMarkers(data, ({ $user }) => {
    const id = idOf($user, hydrated);
    const name = names.get(id);
    return { $user: id, ...(name === undefined ? {} : { name }) };
  });
}

function idOf(user: string, hydrated: AuthContext): string {
  if (user !== CALLER) return user;
  if (hydrated.uid && hydrated.principalType !== "service") return hydrated.uid;
  throw new FlamingoError("INVALID_QUERY", '{ "$user": "caller" } needs a person who makes the write, and this caller is a service.', {
    hint: "Name the person by their user ID ('usr_...').",
  });
}

async function findPeople(
  deps: Pick<DatabaseWritesDependencies, "env">,
  meta: DatabaseWritesMeta,
  ids: string[],
): Promise<Person[]> {
  const people = await deps.env.ORG_DO.getByName(doNames.org(meta.orgId)).people(ids);
  const found = new Set(people.map(({ id }) => id));
  const missing = ids.find((id) => !found.has(id));
  if (missing === undefined) return people;
  throw new FlamingoError("NOT_FOUND", `No person '${missing}' has signed in to this organization.`, {
    details: { userId: missing },
    hint: "A $user value holds a user ID ('usr_...') of someone in the organization: take it from db.people() (in a page, usePeople() or <UserPicker>), or from org_inspect({ section: 'members' }).",
  });
}
