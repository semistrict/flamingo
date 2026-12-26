import { Card, CardContent, CardHeader, CardTitle } from "flamingo/react";
import { Chart } from "flamingo/charts";
import type { Issue, Week } from "@/lib/activity";

/** How busy the repository was, and what its open issues are about. */
export function Charts({ weeks, issues }: { weeks: Week[] | null | undefined; issues?: Issue[] }) {
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {weeks !== null && (
        <Card>
          <CardHeader>
            <CardTitle>Commits by week</CardTitle>
          </CardHeader>
          <CardContent>
            <Chart type="area" data={weeks} x="week" y="commits" labels={{ commits: "Commits" }} height={220} aria-label="Commits by week" />
          </CardContent>
        </Card>
      )}
      {issues?.length !== 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Open issues by label</CardTitle>
          </CardHeader>
          <CardContent>
            <Chart horizontal data={issues && byLabel(issues)} x="label" y="issues" labels={{ issues: "Issues" }} height={220} aria-label="Open issues by label" />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function byLabel(issues: Issue[]) {
  const counts = new Map<string, number>();
  for (const label of issues.flatMap(({ labels }) => (labels.length ? labels : ["No label"]))) counts.set(label, (counts.get(label) ?? 0) + 1);
  return [...counts]
    .map(([label, count]) => ({ label, issues: count }))
    .sort((a, b) => b.issues - a.issues)
    .slice(0, 6);
}
