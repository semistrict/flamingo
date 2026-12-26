import { lazy, Suspense } from "react";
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
import { createFileRoute, Outlet, useNavigate, useParams } from "flamingo/router";
import { DataTable, type DataTableColumn } from "flamingo/table";
import RefreshCw from "flamingo/icons/refresh-cw";
import { byDay, EarthquakesContext, strengthOf, STRENGTHS, useEarthquakes, type Quake } from "@/lib/earthquakes";

// 3D is large: the numbers show while it loads.
const Globe = lazy(() => import("@/components/globe"));

const COLUMNS: DataTableColumn<Quake>[] = [
  {
    accessorKey: "magnitude",
    header: "Magnitude",
    cell: ({ row }) => <Badge variant={strengthOf(row.original).badge}>{row.original.magnitude.toFixed(1)}</Badge>,
  },
  { accessorKey: "place", header: "Place" },
  { accessorKey: "time", header: "Time" },
  { accessorKey: "depth", header: "Depth", format: { style: "unit", unit: "kilometer", maximumFractionDigits: 0 } },
];

export const Route = createFileRoute("/earthquakes")({ component: Earthquakes });

function Earthquakes() {
  const { data, error, loading, reload } = useEarthquakes();
  // The one that is chosen is in the address, /earthquakes/us7000abcd, and earthquakes.$id.tsx tells about it.
  const { id } = useParams({ strict: false });
  const navigate = useNavigate();
  const pick = (quake: Quake) => navigate({ to: "/earthquakes/$id", params: { id: quake.id }, replace: true, resetScroll: false });
  const chosen = data?.quakes.find((quake) => quake.id === id) ?? data?.quakes[0] ?? null;

  return (
    <Stack gap="lg">
      <title>Earthquakes · Charts</title>
      <PageHeader>
        <PageTitle>Earthquakes this week</PageTitle>
        <PageDescription>Magnitude 2.5 and more, from the U.S. Geological Survey</PageDescription>
        {/* The feed is outside Flamingo, which cannot tell when it changes. The site's own records, as in index.tsx, need no such button. */}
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
          <div className="grid items-start gap-4 md:grid-cols-5">
            <Card className="md:col-span-3">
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
            <Card className="md:col-span-2">
              <CardHeader>
                <CardTitle>When</CardTitle>
              </CardHeader>
              <CardContent>
                <Chart data={data && byDay(data.quakes)} x="day" y={STRENGTHS.map(({ name }) => name)} stacked height={360} aria-label="Earthquakes by day and magnitude" />
                {data && <p className="text-xs text-muted-foreground">Days by UTC, up to {data.until.toLocaleString()}. The first and the last are not whole.</p>}
              </CardContent>
            </Card>
          </div>
          {data && (
            <EarthquakesContext value={data.quakes}>
              <Outlet />
            </EarthquakesContext>
          )}
          <DataTable aria-label="Earthquakes" data={data?.quakes} columns={COLUMNS} search="Search places" pageSize={10} exportAs="earthquakes.csv" onRowClick={pick} />
        </>
      )}
    </Stack>
  );
}

function Numbers({ quakes }: { quakes?: Quake[] }) {
  const strongest = quakes?.[0];
  const deepest = quakes?.reduce((a, b) => (b.depth > a.depth ? b : a));
  return (
    <section className="grid gap-3 sm:grid-cols-3" aria-label="In short">
      <Stat label="Earthquakes" value={quakes?.length ?? "–"} delta="In seven days" />
      <Stat label="Strongest" value={strongest?.magnitude.toFixed(1) ?? "–"} delta={strongest?.place} />
      <Stat label="Deepest" value={deepest ? `${Math.round(deepest.depth)} km` : "–"} delta={deepest?.place} />
    </section>
  );
}
