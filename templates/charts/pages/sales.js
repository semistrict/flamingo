import { useLive } from "flamingo/react";
import { utcDate } from "./utc-date.js";

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

/** Monthly sales from the `sales` collection. The chart changes with its records. */
export function useSales() {
  // One more than fit, to notice that there are too many instead of showing a partial total.
  const { records, loading, error } = useLive("sales", { limit: 13 });
  return { title: "Monthly sales", ...show(records, loading, error) };
}

function show(records, loading, error) {
  if (error) return { message: `Cannot follow sales. ${error.message}` };
  if (loading) return { message: "Loading sales…" };
  if (!records.length) return { message: "Import sales.csv into the sales collection to see the chart." };
  if (records.length > 12) return { message: "This chart takes up to 12 monthly sales records." };
  const rows = records.map((record) => record.data).sort((a, b) => String(a.month).localeCompare(b.month));
  if (!rows.every(isMonth) || new Set(rows.map((row) => row.month)).size < rows.length) {
    return { message: "Use one row per month (YYYY-MM) with nonnegative online and retail amounts." };
  }
  return { chart: salesChart(rows) };
}

const isMonth = ({ month, online, retail }) => /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && online >= 0 && retail >= 0;

const salesChart = (rows) => ({
  series: [
    { name: "Online", color: "var(--chart-1)" },
    { name: "Retail", color: "var(--chart-2)" },
  ],
  buckets: rows.map(({ month, online, retail }) => ({
    name: utcDate(month, { month: "long", year: "numeric" }),
    label: utcDate(month, { month: "short" }),
    values: [online, retail],
  })),
  format: (value) => dollars.format(value),
  source: `Sample sales in USD · sales collection · ${rows.length} monthly records`,
});
