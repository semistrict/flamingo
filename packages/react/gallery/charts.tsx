/** `flamingo/charts` and a few icons. */
import Activity from "flamingo/icons/activity";
import Rocket from "flamingo/icons/rocket";
import { Button, Card, Row, Stack, Stat } from "../src/index.ts";
import { Chart, defineChart, dot, Plot, scaleLinear, Sparkline, tooltip } from "../src/charts/index.ts";

const VISITS = Array.from({ length: 30 }, (_, day) => ({
  day: `2026-03-${String(day + 1).padStart(2, "0")}`,
  web: Math.round(900 + 400 * Math.sin(day / 4) + day * 20),
  app: Math.round(300 + 160 * Math.cos(day / 5) + day * 14),
}));
const TEAMS = ["Red", "Blue", "Green"].flatMap((team, index) => ["Q1", "Q2", "Q3", "Q4"].map((quarter, at) => ({ quarter, team, cost: 12_000 * (index + 1) + 4_000 * ((at * 7 + index) % 4) })));
const COUNTRIES = [
  { name: "Germany", users: 420 },
  { name: "United Kingdom of Great Britain", users: 310 },
  { name: "France", users: 208 },
  { name: "Brazil", users: 120 },
  { name: "Japan", users: 96 },
  { name: "Chile", users: 60 },
  { name: "Ghana", users: 44 },
  { name: "Peru", users: 12 },
];

const SIZES = Array.from({ length: 80 }, (_, index) => ({ size: (index * 37) % 100, time: ((index * 37) % 100) * 0.8 + ((index * 53) % 40) }));
const scatter = defineChart({
  marks: [dot(SIZES, { x: "size", y: "time", fill: "var(--chart-2)", fillOpacity: 0.6 })],
  scales: { x: { scale: scaleLinear, axis: { label: "Size" } }, y: { scale: scaleLinear, grid: true, axis: { label: "Seconds" } } },
  tooltip,
});

export function Charts() {
  return (
    <>
      <Card title="Icons and small charts" actions={<Button size="sm" icon={<Rocket />}>Launch</Button>}>
        <Row gap="lg">
          <Stat label="Visits" value={<>1,204 <Sparkline values={VISITS.map(({ web }) => web)} /></>} delta={<><Activity /> 12% more</>} />
          <Rocket size={32} aria-label="Rocket" />
        </Row>
      </Card>
      <div className="fl-grid">
        <Card title="Lines">
          <Chart type="line" data={VISITS} x="day" y={["web", "app"]} labels={{ web: "Website", app: "App" }} aria-label="Visits by day" />
        </Card>
        <Card title="Area">
          <Chart type="area" data={VISITS} x="day" y="web" aria-label="Visits to the website" />
        </Card>
        <Card title="Stacked area">
          <Chart type="area" data={VISITS} x="day" y={["web", "app"]} stacked aria-label="All visits" />
        </Card>
        <Card title="Groups">
          <Chart data={TEAMS} x="quarter" y="cost" series="team" format={{ style: "currency", currency: "USD" }} aria-label="Cost by quarter and team" />
        </Card>
        <Card title="Shares">
          <Chart data={TEAMS} x="quarter" y="cost" series="team" stacked="percent" aria-label="Share of the cost" />
        </Card>
        <Card title="Horizontal">
          <Chart data={COUNTRIES} x="name" y="users" horizontal aria-label="Users by country" />
        </Card>
        <Card title="Donut">
          <Chart type="donut" data={COUNTRIES} x="name" y="users" aria-label="Share of users" />
        </Card>
        <Card title="Plot">
          <Plot definition={scatter} aria-label="Size and time" />
        </Card>
      </div>
      <Stack>
        <Chart data={undefined} x="a" y="b" height={60} aria-label="Loading" />
        <Chart data={[]} x="a" y="b" aria-label="Nothing" />
      </Stack>
    </>
  );
}
