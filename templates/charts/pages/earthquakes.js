import { useState } from "react";
import { useSite } from "flamingo/react";
import { utcDate } from "./utc-date.js";

const FEED = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson";
const DAY = 86_400_000;

/** A week of earthquakes from the public feed of USGS, asked for with `load()`. */
export function useEarthquakes() {
  const { site } = useSite();
  const [{ chart, message, loading }, setState] = useState({ loading: false });

  const load = async () => {
    setState({ chart, message: "Loading earthquakes…", loading: true });
    try {
      const response = await site.fetch(FEED);
      if (!response.ok) throw new Error(`USGS returned HTTP ${response.status}`);
      setState({ chart: quakeChart(await response.json()), loading: false });
    } catch (error) {
      setState({ chart, message: `Could not load the USGS feed. ${error.message}`, loading: false });
    }
  };
  return { title: "Earthquakes worldwide · magnitude 2.5+", chart, message, loading, load };
}

function quakeChart({ metadata, features }) {
  const end = metadata.generated;
  const start = end - 7 * DAY;
  const firstDay = Math.floor(start / DAY);
  // Seven days up to now touch eight dates.
  const buckets = Array.from({ length: 8 }, (_, index) => {
    const label = utcDate((firstDay + index) * DAY, { month: "short", day: "numeric" });
    return { name: `${label} UTC`, label, values: [0, 0, 0] };
  });
  for (const { properties } of features) {
    const { mag, time, type } = properties;
    if (type !== "earthquake" || !(mag >= 2.5) || !(time >= start && time <= end)) continue;
    buckets[Math.floor(time / DAY) - firstDay].values[mag < 4 ? 0 : mag < 5 ? 1 : 2]++;
  }
  const until = new Date(end).toISOString().slice(0, 16).replace("T", " ");
  return {
    series: [
      { name: "2.5 to <4", color: "var(--chart-6)" },
      { name: "4 to <5", color: "var(--chart-3)" },
      { name: "5+", color: "var(--chart-1)" },
    ],
    buckets,
    format: (value) => value.toLocaleString("en-US"),
    source: `USGS · Seven days ending ${until} UTC · First and last dates are partial.`,
  };
}
