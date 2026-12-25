/** Where the Source tab is, as a path under `/console/sites/:siteId/source/`: `files/<path>`, `commits` or `commits/<oid>`. */
export type GitLocation =
  | { view: "files"; path: string }
  | { view: "commits" }
  | { view: "commit"; oid: string };

export const GIT_ROOT: GitLocation = { view: "files", path: "" };

/** `null` when `subpath` names no view. */
export function parseGitLocation(subpath: string): GitLocation | null {
  const [section, ...rest] = subpath.split("/").filter(Boolean);
  if (section === undefined) return GIT_ROOT;
  if (section === "files") return { view: "files", path: rest.join("/") };
  if (section !== "commits" || rest.length > 1) return null;
  return rest[0] ? { view: "commit", oid: rest[0] } : { view: "commits" };
}

export function formatGitLocation(location: GitLocation): string {
  switch (location.view) {
    case "files":
      return location.path ? `files/${location.path}` : "";
    case "commits":
      return "commits";
    case "commit":
      return `commits/${location.oid}`;
  }
}

export function shortOid(oid: string): string {
  return oid.slice(0, 7);
}

const COMMIT_ID_RE = /^[0-9a-f]{40}$/;

/** A full ref name or commit id as people know it: `main`, `tag v1.2`, `flamingo/deploy`, `commit 1a2b3c4`. */
export function revisionLabel(revision: string): string {
  if (revision.startsWith("refs/heads/")) return revision.slice("refs/heads/".length);
  if (revision.startsWith("refs/tags/")) return `tag ${revision.slice("refs/tags/".length)}`;
  if (COMMIT_ID_RE.test(revision)) return `commit ${shortOid(revision)}`;
  return revision.replace(/^refs\//, "");
}

/** The revisions to choose from: branches, tags, then other refs; and `current`, when it is none of them. */
export function revisionOptions(
  refs: readonly string[],
  current: string | null,
): Array<{ value: string; label: string }> {
  const rank = (ref: string) => (ref.startsWith("refs/heads/") ? 0 : ref.startsWith("refs/tags/") ? 1 : 2);
  const revisions = [...refs].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  if (current && !refs.includes(current)) revisions.unshift(current);
  return revisions.map((value) => ({ value, label: revisionLabel(value) }));
}
