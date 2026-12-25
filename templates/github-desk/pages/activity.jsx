import { Card, useLoad } from "flamingo/react";
import { useGitHub } from "./github.js";

/** The commits of each week of the last year. */
export function Activity({ repo }) {
  const gh = useGitHub();
  const { data: weeks, loading } = useLoad(repo, (signal) => loadActivity(gh, repo, signal));
  if (!loading && !weeks) return null;

  return (
    <>
      <h2>📈 Activity</h2>
      <Card>
        <p className="muted">{weeks ? `${weeks.reduce((sum, week) => sum + week.total, 0)} commits in the last year` : "GitHub is computing activity…"}</p>
        {weeks && <Bars weeks={weeks} />}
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

function Bars({ weeks }) {
  const most = Math.max(1, ...weeks.map((week) => week.total));
  const width = 100 / weeks.length;
  return (
    <svg className="bars" viewBox="0 0 100 40" preserveAspectRatio="none">
      {weeks.map(({ week, total }, index) => {
        const height = Math.max((total / most) * 38, 0.4);
        return (
          <rect key={week} x={(index + 0.15) * width} y={40 - height} width={width * 0.7} height={height} rx="0.4">
            <title>{`${new Date(week * 1000).toLocaleDateString()}: ${total} commits`}</title>
          </rect>
        );
      })}
    </svg>
  );
}
