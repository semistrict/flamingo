import { Stat } from "flamingo/react";
import type { Activity } from "@/lib/activity";
import type { Pulse } from "@/lib/use-pulse";

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });

export function Summary({ pulse: { activity } }: { pulse: Pulse }) {
  return (
    <section className="grid gap-3 sm:grid-cols-3" aria-label="Repository summary">
      {activity.data ? <Numbers {...activity.data} /> : <Pending reason={activity.error ? "Fetch failed" : "Loading live data…"} />}
    </section>
  );
}

function Numbers({ pulls, issues, releases: [latest] }: Activity) {
  const drafts = pulls.filter((pull) => pull.draft).length;
  const bugs = issues.filter((issue) => issue.labels.some((label) => /bug/i.test(label))).length;
  return (
    <>
      <Stat label="Open pull requests" value={pulls.length} delta={`${pulls.length - drafts} ready · ${drafts} draft`} />
      <Stat label="Open issues" value={issues.length} delta={`${bugs} tagged bug`} />
      <Stat label="Latest release" value={latest?.tagName ?? "None"} delta={latest ? `Published ${day(latest.publishedAt)}` : "No published releases"} />
    </>
  );
}

const Pending = ({ reason }: { reason: string }) => ["Open pull requests", "Open issues", "Latest release"].map((label) => <Stat key={label} label={label} value="—" delta={reason} />);
