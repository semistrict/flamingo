import { lazy, Suspense, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  PageAction,
  PageDescription,
  PageHeader,
  PageTitle,
  Skeleton,
  Stack,
  Stat,
} from "flamingo/react";
import { Chart } from "flamingo/charts";
import { createFileRoute } from "flamingo/router";
import { DataTable } from "flamingo/table";
import RefreshCw from "flamingo/icons/refresh-cw";
import { byDay, strengthOf, STRENGTHS, useEarthquakes } from "../use-earthquakes.js";

// 3D is large: the numbers show while it loads.
const Globe = lazy(() => import("../globe.jsx"));

const COLUMNS = [
  {
    accessorKey: "magnitude",
    header: "Magnitude",
    cell: ({ row, getValue }) => <Badge variant={strengthOf(row.original).badge}>{getValue().toFixed(1)}</Badge>,
  },
  { accessorKey: "place", header: "Place" },
  { accessorKey: "time", header: "Time" },
  { accessorKey: "depth", header: "Depth", format: { style: "unit", unit: "kilometer", maximumFractionDigits: 0 } },
];

export const Route = createFileRoute("/earthquakes")({ component: Earthquakes });

function Earthquakes() {
  const { data, error, loading, reload } = useEarthquakes();
  const [picked, pick] = useState(null);
  const chosen = picked ?? data?.quakes[0] ?? null;

  return (
    <Stack gap="lg">
      <title>Earthquakes · Charts</title>
      <PageHeader>
        <PageTitle>Earthquakes this week</PageTitle>
        <PageDescription>Magnitude 2.5 and more, from the U.S. Geological Survey</PageDescription>
        {/* The feed is outside Flamingo, which cannot tell when it changes. The site's own records, as in index.jsx, need no such button. */}
        <PageAction>
          <Button variant="outline" disabled={loading} onClick={reload}>
            <RefreshCw />
            Reload from USGS
          </Button>
        </PageAction>
      </PageHeader>
      {error && <Alert variant="destructive">Could not load the earthquakes: {error.message}</Alert>}
      {!error && (
        <>
          <Numbers quakes={data?.quakes} />
          <div className="charts">
            <Card>
              <CardHeader>
                <CardTitle>Where</CardTitle>
                <CardDescription>Each earthquake is a needle, longer for a higher magnitude. Turn the globe, or click one.</CardDescription>
              </CardHeader>
              <CardContent>
                <Suspense fallback={<Skeleton height={400} />}>
                  <Globe quakes={data?.quakes ?? []} chosen={chosen} onChoose={pick} />
                </Suspense>
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>When</CardTitle>
              </CardHeader>
              <CardContent>
                <Chart data={data && byDay(data.quakes)} x="day" y={STRENGTHS.map(({ name }) => name)} stacked height={360} aria-label="Earthquakes by day and magnitude" />
                {data && <p className="fl-muted">Days by UTC, up to {data.until.toLocaleString()}. The first and the last are not whole.</p>}
              </CardContent>
            </Card>
          </div>
          <DataTable aria-label="Earthquakes" data={data?.quakes} columns={COLUMNS} search="Search places" pageSize={10} exportAs="earthquakes.csv" onRowClick={pick} />
        </>
      )}
    </Stack>
  );
}

function Numbers({ quakes }) {
  const strongest = quakes?.[0];
  const deepest = quakes?.reduce((a, b) => (b.depth > a.depth ? b : a), quakes[0]);
  return (
    <section className="numbers" aria-label="In short">
      <Stat label="Earthquakes" value={quakes?.length ?? "–"} delta="In seven days" />
      <Stat label="Strongest" value={strongest?.magnitude.toFixed(1) ?? "–"} delta={strongest?.place} />
      <Stat label="Deepest" value={deepest ? `${Math.round(deepest.depth)} km` : "–"} delta={deepest?.place} />
    </section>
  );
}
