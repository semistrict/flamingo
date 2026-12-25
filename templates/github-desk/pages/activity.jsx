import { Card, useLoad } from "flamingo/react";
import { Chart } from "flamingo/charts";
import Pulse from "flamingo/icons/activity";
import { useGitHub } from "./github.js";

/** The commits of each week of the last year. */
export function Activity({ repo }) {
  const gh = useGitHub();
  const { data: weeks, loading } = useLoad(repo, (signal) => loadActivity(gh, repo, signal));
  if (!loading && !weeks) return null;

  return (
    <>
      <h2>
        <Pulse /> Activity
      </h2>
      <Card>
        <p className="fl-muted">{weeks ? `${weeks.reduce((sum, week) => sum + week.total, 0)} commits in the last year` : "GitHub is computing activity…"}</p>
        <Chart
          data={weeks?.map(({ week, total }) => ({ week: new Date(week * 1000), total }))}
          x="week"
          y="total"
          labels={{ total: "Commits" }}
          height={160}
          aria-label="Commits by week"
        />
      </Card>
    </>
  );
}

/** GitHub computes this on demand: while it does, ask again shortly, unless the page has moved on. */
async function loadActivity(gh, repo, signal) {
  for (let attempt = 0; attempt < 6 && !signal.aborted; attempt++) {
    const weeks = await gh(`/repos/${repo}/stats/commit_activity`);
    if (Array.isArray(weeks)) return weeks;
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  return null;
}
