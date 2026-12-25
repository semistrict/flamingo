import { Stat } from "flamingo/react";
import { day } from "./sections.jsx";

export function Summary({ pulse: { connected, name, activity } }) {
  return (
    <section className="summary" aria-label="Repository summary">
      {activity.data ? <Numbers {...activity.data} /> : <Pending reason={activity.error ? "Fetch failed" : "Loading live data…"} />}
      <Stat label="Active Repo" value={connected ? name.split("/")[1] : "Sample"} delta={connected ? name : "Connect GitHub to go live"} />
    </section>
  );
}

function Numbers({ pulls, issues, releases: [latest] }) {
  const drafts = pulls.filter((pull) => pull.draft).length;
  const bugs = issues.filter((issue) => issue.labels.some((label) => /bug/i.test(label))).length;
  return (
    <>
      <Stat label="Open PRs" value={pulls.length} delta={`${pulls.length - drafts} ready · ${drafts} draft`} />
      <Stat label="Triage Issues" value={issues.length} delta={`${bugs} tagged bug`} />
      <Stat label="Latest Release" value={latest?.tagName ?? "None"} delta={latest ? `Published ${day(latest.publishedAt)}` : "No published releases"} />
    </>
  );
}

const Pending = ({ reason }) => ["Open PRs", "Triage Issues", "Latest Release"].map((label) => <Stat key={label} label={label} value="—" delta={reason} />);
