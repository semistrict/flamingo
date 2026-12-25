import type { ComponentProps } from "react";
import { Link, linkOptions } from "@tanstack/react-router";
import { formatGitLocation, type GitLocation } from "./git-location.ts";

/** What of which site's repository is open: every link in the Source tab starts from here. */
export interface GitScope {
  siteId: string;
  /** The full ref name or commit id in the URL; none for the default branch. */
  revision?: string;
}

/** Where to navigate for a location in the Source tab. */
export function gitLinkOptions({ siteId, revision }: GitScope, location: GitLocation) {
  const subpath = formatGitLocation(location);
  const search = revision ? { ref: revision } : {};
  return subpath
    ? linkOptions({ to: "/console/sites/$siteId/source/$", params: { siteId, _splat: subpath }, search })
    : linkOptions({ to: "/console/sites/$siteId/$tab", params: { siteId, tab: "source" }, search });
}

type GitLinkProps = Omit<ComponentProps<"a">, "href"> & GitScope & { location: GitLocation };

export function GitLink({ siteId, revision, location, ...props }: GitLinkProps) {
  return <Link {...gitLinkOptions({ siteId, revision }, location)} {...props} />;
}
