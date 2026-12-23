import { FlamingoError, isValidSiteId, siteNotFound, sitesMatching, type AuthContext } from "@flamingo/protocol";
import type { FlamingoBackend } from "./backend.ts";

/** The ID of the site that `reference` (its ID, name or slug) stands for, among those the caller can see. */
async function resolveSiteId(backend: FlamingoBackend, auth: AuthContext, reference: string): Promise<string> {
  // Whether an ID exists is for the command itself to find out: most calls pass one.
  if (isValidSiteId(reference)) return reference;
  const { sites } = await backend.orgOverview(auth);
  const matches = sitesMatching(sites, reference);
  if (matches.length > 1) {
    throw new FlamingoError("INVALID_QUERY", `${matches.length} sites are called '${reference}'.`, {
      details: { sites: matches.map(({ id, name, slug }) => ({ id, name, slug })) },
      hint: "Pass the ID of the one you mean, from details.sites.",
    });
  }
  if (!matches[0]) throw siteNotFound(reference);
  return matches[0].id;
}

/**
 * `input` with the sites it names replaced by their IDs. People call sites by name, and so do
 * the agents they talk to. `confirmSiteId` stays as given: deleting a site takes its real ID.
 */
export async function withSiteIds<T extends Record<string, unknown>>(
  backend: FlamingoBackend,
  auth: AuthContext,
  input: T,
): Promise<T> {
  const { siteId, siteIds } = input;
  return {
    ...input,
    ...(typeof siteId === "string" && { siteId: await resolveSiteId(backend, auth, siteId) }),
    ...(Array.isArray(siteIds) && {
      siteIds: await Promise.all(siteIds.map((site: string) => resolveSiteId(backend, auth, site))),
    }),
  };
}
