import { useState } from "react";
import { Button, Page } from "flamingo/react";
import { Chart, totalOf } from "./chart.jsx";
import { useEarthquakes } from "./earthquakes.js";
import { useSales } from "./sales.js";
import "./app.css";

export default function App() {
  const sales = useSales();
  const quakes = useEarthquakes();
  const [shown, setShown] = useState("sales");
  // What was chosen in each chart stays when you look at the other one.
  const [views, setViews] = useState({ sales: { hidden: [] }, quakes: { hidden: [] } });
  const view = views[shown];
  const { title, chart, message } = shown === "sales" ? sales : quakes;

  const showQuakes = () => {
    setShown("quakes");
    if (!quakes.chart && !quakes.loading) quakes.load();
  };

  return (
    <Page style={{ "--fl-page-max": "850px" }}>
      <title>Sales and earthquakes · Charts</title>
      <nav aria-label="Data source">
        <button aria-pressed={shown === "sales"} onClick={() => setShown("sales")}>
          Sales CSV
        </button>
        <button aria-pressed={shown === "quakes"} onClick={showQuakes}>
          USGS earthquakes
        </button>
      </nav>
      <header>
        <div>
          <h1>{title}</h1>
          {chart && <strong id="total">{chart.format(totalOf(chart, view.hidden))}</strong>}
        </div>
        {shown === "quakes" && (
          <Button size="sm" disabled={quakes.loading} onClick={quakes.load}>
            Refresh feed
          </Button>
        )}
      </header>
      {message && (
        <p className="message" role="status">
          {message}
        </p>
      )}
      {chart && <Chart chart={chart} view={view} onChange={(change) => setViews({ ...views, [shown]: { ...view, ...change } })} />}
    </Page>
  );
}
