import { useLive } from "flamingo/react";

const newest = [{ field: "number", dir: "desc" }];

/** The sample from seed.jsonc, or whatever an owner of the site stored in its place. */
export function useSample() {
  const meta = useLive("pulse_meta");
  const about = meta.byId.get("latest")?.data;
  const pulls = useLive("pulse_pulls", { orderBy: newest });
  const issues = useLive("pulse_issues", { orderBy: newest });
  const releases = useLive("pulse_releases", { orderBy: [{ field: "publishedAt", dir: "desc" }] });
  const data = ({ records }) => records.map((record) => record.data);
  return {
    name: about?.repo ?? "acme/edge-runtime",
    fetchedAt: about?.lastSyncedAt ?? Date.now(),
    // A site that began with an older sample has none.
    weeks: meta.loading ? undefined : (about?.commitsByWeek ?? null),
    pulls: data(pulls),
    issues: data(issues),
    releases: data(releases),
  };
}
