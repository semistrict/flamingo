import { useLoad, useSite } from "flamingo/react";

const FEED = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson";

/** What a magnitude is called here, its badge, and its color of the theme: the one that the chart gives a first, second and third series. */
export const STRENGTHS = [
  { name: "5 and more", from: 5, badge: "destructive", color: "--chart-1" },
  { name: "4 to 5", from: 4, badge: "warning", color: "--chart-2" },
  { name: "2.5 to 4", from: 2.5, badge: "secondary", color: "--chart-3" },
];

export const strengthOf = ({ magnitude }) => STRENGTHS.find(({ from }) => magnitude >= from);

/** The earthquakes of the last seven days, the strongest first, from the public feed of the U.S. Geological Survey. */
export function useEarthquakes() {
  const { site } = useSite();
  return useLoad("earthquakes", async () => {
    // flamingo.jsonc allows this address: the site asks for it on the page's behalf.
    const response = await site.fetch(FEED);
    if (!response.ok) throw new Error(`USGS answered with HTTP ${response.status}`);
    const { metadata, features } = await response.json();
    return { until: new Date(metadata.generated), quakes: features.filter(isEarthquake).map(toQuake).sort((a, b) => b.magnitude - a.magnitude) };
  });
}

const isEarthquake = ({ properties: { type, mag } }) => type === "earthquake" && mag >= 2.5;

const toQuake = ({ id, properties: { mag, place, time, url }, geometry }) => {
  const [longitude, latitude, depth] = geometry.coordinates;
  return { id, magnitude: mag, place: place ?? "Unknown place", time: new Date(time), url, longitude, latitude, depth };
};

/** How many there were of each strength, for each day by UTC. */
export function byDay(quakes) {
  const days = new Map();
  for (const quake of quakes) {
    const day = quake.time.toISOString().slice(0, 10);
    if (!days.has(day)) days.set(day, { day, ...Object.fromEntries(STRENGTHS.map(({ name }) => [name, 0])) });
    days.get(day)[strengthOf(quake).name]++;
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}
