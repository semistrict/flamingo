import { Card, useLoad } from "flamingo/react";
import { Chart } from "flamingo/charts";
import Pulse from "flamingo/icons/activity";
import { Heading } from "@/components/heading";
import { useGitHub, type GitHub } from "@/lib/github";

/** The commits of a week, which began at a time in seconds. */
interface Week {
  week: number;
  total: number;
}

/** The commits of each week of the last year. */
export function Activity({ repo }: { repo: string }) {
  const gh = useGitHub();
  const { data: weeks, loading } = useLoad(repo, (signal) => loadActivity(gh, repo, signal));
  if (!loading && !weeks) return null;

  return (
    <>
      <Heading>
        <Pulse /> Activity
      </Heading>
      <Card>
        <p className="text-xs text-muted-foreground">
          {weeks ? `${weeks.reduce((sum, week) => sum + week.total, 0)} commits in the last year` : "GitHub is computing activity…"}
        </p>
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
async function loadActivity(gh: GitHub, repo: string, signal: AbortSignal): Promise<Week[] | null> {
  for (let attempt = 0; attempt < 6 && !signal.aborted; attempt++) {
    const weeks = await gh<Week[] | object>(`/repos/${repo}/stats/commit_activity`);
    if (Array.isArray(weeks)) return weeks;
    await new Promise((resolve) => setTimeout(resolve, 2500));
  }
  return null;
}
