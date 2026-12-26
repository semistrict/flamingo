import { useState } from "react";
import { Alert, Button, Card, CardAction, CardContent, CardHeader, CardTitle, Empty, LiveStatus, PageAction, PageHeader, PageTitle, Stack, Stat, Tabs, TabsList, TabsTrigger, useLive } from "flamingo/react";
import { Chart, Sparkline } from "flamingo/charts";
import { createFileRoute } from "flamingo/router";
import { DataTable, type DataTableColumn } from "flamingo/table";
import Upload from "flamingo/icons/upload";
import { SalesImport } from "@/components/sales-import";
import type { Month } from "@/lib/sales";

const USD = { style: "currency", currency: "USD", maximumFractionDigits: 0 } as const;
const dollars = new Intl.NumberFormat("en-US", USD);
const CHANNELS = { online: "Online", retail: "Retail" } as const;

type Look = "bar" | "area" | "line";

const COLUMNS: DataTableColumn<Month>[] = [
  { accessorKey: "month", header: "Month" },
  { accessorKey: "online", header: CHANNELS.online, format: USD },
  { accessorKey: "retail", header: CHANNELS.retail, format: USD },
  { id: "total", header: "Total", accessorFn: (row) => row.online + row.retail, format: USD },
];

export const Route = createFileRoute("/")({ component: Sales });

/** Sales by month, from the `sales` collection. Everything here changes with its records. */
function Sales() {
  const sales = useLive<Month>("sales", { orderBy: [{ field: "month", dir: "asc" }], limit: 120 });
  const [look, setLook] = useState<Look>("bar");
  const [importing, setImporting] = useState(false);
  // Without data, the charts and the table say that they are loading.
  const months = sales.loading ? undefined : sales.records.map(({ data }) => data);

  return (
    <Stack gap="lg">
      <title>Sales · Charts</title>
      <PageHeader>
        <PageTitle>
          Monthly sales <LiveStatus of={sales} />
        </PageTitle>
        <PageAction>
          <Button variant="outline" onClick={() => setImporting(true)}>
            <Upload />
            Import CSV
          </Button>
        </PageAction>
      </PageHeader>
      <SalesImport open={importing} onClose={() => setImporting(false)} known={sales.byId} />

      {sales.error && <Alert variant="destructive">Could not follow the sales: {sales.error.message}</Alert>}
      {months?.length === 0 && <Empty>No sales yet. Import a CSV file with the columns month, online and retail.</Empty>}
      {months?.length !== 0 && !sales.error && (
        <>
          <Totals months={months ?? []} />
          <div className="grid items-start gap-4 md:grid-cols-5">
            <Card className="md:col-span-3">
              <CardHeader>
                <CardTitle>By month</CardTitle>
                <CardAction>
                  <Tabs value={look} onValueChange={setLook}>
                    <TabsList aria-label="Kind of chart">
                      <TabsTrigger value="bar">Bars</TabsTrigger>
                      <TabsTrigger value="area">Area</TabsTrigger>
                      <TabsTrigger value="line">Lines</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </CardAction>
              </CardHeader>
              <CardContent>
                <Chart type={look} data={months} x="month" y={["online", "retail"]} labels={CHANNELS} stacked={look !== "line"} format={USD} aria-label="Sales by month" />
              </CardContent>
            </Card>
            <Card className="md:col-span-2">
              <CardHeader>
                <CardTitle>By channel</CardTitle>
              </CardHeader>
              <CardContent>
                <Chart type="donut" data={months && shares(months)} x="channel" y="total" format={USD} aria-label="Sales by channel" />
              </CardContent>
            </Card>
          </div>
          <DataTable aria-label="Months" data={months} columns={COLUMNS} defaultSort={{ id: "month", desc: true }} pageSize={12} exportAs="sales.csv" />
        </>
      )}
    </Stack>
  );
}

function Totals({ months }: { months: Month[] }) {
  const online = months.map((month) => month.online);
  const retail = months.map((month) => month.retail);
  const both = months.map((month) => month.online + month.retail);
  return (
    <section className="grid gap-3 sm:grid-cols-3" aria-label="Totals">
      <Total label="Total" values={both} />
      <Total label={CHANNELS.online} values={online} />
      <Total label={CHANNELS.retail} values={retail} />
    </section>
  );
}

/** A sum, and how its last month compares with the one before. */
function Total({ label, values }: { label: string; values: number[] }) {
  const [before = 0, last] = values.slice(-2);
  const change = before > 0 && last !== undefined ? (last - before) / before : null;
  return (
    <Stat
      label={label}
      value={
        <>
          {dollars.format(sum(values))} {values.length > 1 && <Sparkline values={values} />}
        </>
      }
      delta={change === null ? undefined : `${change.toLocaleString("en-US", { style: "percent", signDisplay: "always" })} in the last month`}
    />
  );
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

const shares = (months: Month[]) => [
  { channel: CHANNELS.online, total: sum(months.map(({ online }) => online)) },
  { channel: CHANNELS.retail, total: sum(months.map(({ retail }) => retail)) },
];
