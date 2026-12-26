import { createContext, use } from "react";
import { useLoad, useSite } from "flamingo/react";

const FEED = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson";

export interface Place {
  latitude: number;
  longitude: number;
}

export interface Quake extends Place {
  id: string;
  magnitude: number;
  place: string;
  time: Date;
  url: string;
  /** In kilometers. */
  depth: number;
}

/** What is read of the feed: https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php. */
interface Feed {
  metadata: { generated: number };
  features: Feature[];
}

interface Feature {
  id: string;
  properties: { type: string; mag: number; place: string | null; time: number; url: string };
  geometry: { coordinates: [longitude: number, latitude: number, depth: number] };
}

/** What a magnitude is called here, its badge, and its color of the theme: the one that the chart gives a first, second and third series. */
export const STRENGTHS = [
  { name: "5 and more", from: 5, badge: "destructive", color: "--chart-1" },
  { name: "4 to 5", from: 4, badge: "warning", color: "--chart-2" },
  { name: "2.5 to 4", from: 2.5, badge: "secondary", color: "--chart-3" },
] as const;

export const strengthOf = ({ magnitude }: Quake) => STRENGTHS.find(({ from }) => magnitude >= from) ?? STRENGTHS[2];

/** The earthquakes of the last seven days, the strongest first, from the public feed of the U.S. Geological Survey. */
export function useEarthquakes() {
  const { site } = useSite();
  return useLoad("earthquakes", async () => {
    // flamingo.jsonc allows this address: the site asks for it on the page's behalf.
    const response = await site.fetch(FEED);
    if (!response.ok) throw new Error(`USGS answered with HTTP ${response.status}`);
    const { metadata, features } = (await response.json()) as Feed;
    return { until: new Date(metadata.generated), quakes: features.filter(isEarthquake).map(toQuake).sort((a, b) => b.magnitude - a.magnitude) };
  });
}

/** The earthquakes, for the pages inside earthquakes.tsx, which has loaded them. */
export const EarthquakesContext = createContext<Quake[]>([]);

export const useQuake = (id: string) => use(EarthquakesContext).find((quake) => quake.id === id);

const isEarthquake = ({ properties: { type, mag } }: Feature) => type === "earthquake" && mag >= 2.5;

function toQuake({ id, properties: { mag, place, time, url }, geometry }: Feature): Quake {
  const [longitude, latitude, depth] = geometry.coordinates;
  return { id, magnitude: mag, place: place ?? "Unknown place", time: new Date(time), url, longitude, latitude, depth };
}

/** How many there were on a day by UTC, by the name of their strength. */
type Day = { day: string } & Record<(typeof STRENGTHS)[number]["name"], number>;

export function byDay(quakes: readonly Quake[]): Day[] {
  const days = new Map<string, Day>();
  for (const quake of quakes) {
    const day = quake.time.toISOString().slice(0, 10);
    const counts = days.get(day) ?? { day, "5 and more": 0, "4 to 5": 0, "2.5 to 4": 0 };
    counts[strengthOf(quake).name]++;
    days.set(day, counts);
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}
