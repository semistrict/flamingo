import { useLive, type LiveOptions } from "flamingo/react";
import type { Activity, Issue, PullRequest, Release, Week } from "@/lib/activity";

interface Meta {
  repo: string;
  lastSyncedAt: string;
  commitsByWeek?: Week[];
}

const newest: LiveOptions["orderBy"] = [{ field: "number", dir: "desc" }];

/** The sample from seed.jsonc, or whatever an owner of the site stored in its place. */
export function useSample(): Activity & { weeks: Week[] | null | undefined } {
  const meta = useLive<Meta>("pulse_meta");
  const about = meta.byId.get("latest")?.data;
  const pulls = useLive<PullRequest>("pulse_pulls", { orderBy: newest });
  const issues = useLive<Issue>("pulse_issues", { orderBy: newest });
  const releases = useLive<Release>("pulse_releases", { orderBy: [{ field: "publishedAt", dir: "desc" }] });
  return {
    name: about?.repo ?? "acme/edge-runtime",
    fetchedAt: about?.lastSyncedAt ?? Date.now(),
    // A site that began with an older sample has none.
    weeks: meta.loading ? undefined : (about?.commitsByWeek ?? null),
    pulls: pulls.records.map(({ data }) => data),
    issues: issues.records.map(({ data }) => data),
    releases: releases.records.map(({ data }) => data),
  };
}
