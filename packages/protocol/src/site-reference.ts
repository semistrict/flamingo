import { FlamingoError } from "./errors.ts";

/**
 * The sites a caller may mean by `reference`: those with exactly this ID, URL slug or name
 * (ignoring case). Names repeat within an organization, so there can be several; never pick one.
 */
export function sitesMatching<T extends { id: string; name: string; slug?: string | null }>(
  sites: readonly T[],
  reference: string,
): T[] {
  const wanted = reference.trim().toLowerCase();
  return sites.filter(
    ({ id, name, slug }) => id === reference.trim() || slug === wanted || name.trim().toLowerCase() === wanted,
  );
}

/** No such site, or none the caller may know about. */
export function siteNotFound(reference?: string): FlamingoError {
  return new FlamingoError("NOT_FOUND", reference === undefined ? "Site not found." : `Site '${reference}' not found.`, {
    hint: "org_inspect lists the organization's sites with their IDs, names and slugs.",
  });
}
