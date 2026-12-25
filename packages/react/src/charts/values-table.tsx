import { placeKey } from "./cartesian.ts";
import type { Point, Points } from "./points.ts";

/** More than this, nobody listens to. */
const MAX_PLACES = 100;

interface ValuesTableProps<T> {
  caption: string;
  points: Points<T>;
  place: (place: Point<T>["x"]) => string;
  number: (value: number) => string;
}

/** The numbers of a chart for screen readers, as nobody else sees them. */
export function ValuesTable<T>({ caption, points: { all, series }, place, number }: ValuesTableProps<T>) {
  const rows = new Map<string | number, { x: Point<T>["x"]; values: Map<string, number> }>();
  for (const point of all) {
    const row = rows.get(placeKey(point)) ?? { x: point.x, values: new Map<string, number>() };
    if (point.y !== null) row.values.set(point.series, (row.values.get(point.series) ?? 0) + point.y);
    rows.set(placeKey(point), row);
  }
  if (rows.size > MAX_PLACES) return null;
  return (
    <div className="fl-chart-table">
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <td />
            {series.map((name) => <th key={name} scope="col">{name}</th>)}
          </tr>
        </thead>
        <tbody>
          {[...rows].map(([key, { x, values }]) => (
            <tr key={key}>
              <th scope="row">{place(x)}</th>
              {series.map((name) => <td key={name}>{values.has(name) ? number(values.get(name)!) : ""}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
