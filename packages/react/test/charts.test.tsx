import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Chart, Sparkline } from "../src/charts/index.ts";
import { slicesOf } from "../src/charts/donut.ts";
import { numberFormats } from "../src/formats/numbers.ts";
import { pointsOf } from "../src/charts/points.ts";
import { axisTimeFormat, toWallTime } from "../src/formats/wall-time.ts";

const MONTHS = [
  { month: "2026-01-01", web: 1200, app: 300 },
  { month: "2026-02-01", web: 1800, app: null },
  { month: "2026-03-01", web: 1500, app: 900 },
];

describe("the points of a chart", () => {
  it("are one for each row and field, or for each row of a series", () => {
    const wide = pointsOf({ data: MONTHS, x: "month", y: ["web", "app"], labels: { app: "The app" } });
    expect(wide.series).toEqual(["web", "The app"]);
    expect(wide.xKind).toBe("time");
    expect(wide.all.map(({ y }) => y)).toEqual([1200, 300, 1800, null, 1500, 900]);

    const long = pointsOf({ data: [{ team: "Red", at: "Mon", n: "3" }, { team: "Blue", at: "Mon", n: 4 }], x: "at", y: "n", series: "team" });
    expect(long.all.map(({ x, y, series }) => [x, y, series])).toEqual([["Mon", 3, "Red"], ["Mon", 4, "Blue"]]);
    expect(long.xKind).toBe("category");
  });

  it("stand at categories unless every x is a time, or every one a number", () => {
    const kind = (...values: unknown[]) => pointsOf({ data: values.map((x) => ({ x })), x: "x", y: () => 1 }).xKind;
    expect(kind(2024, 2025)).toBe("number");
    expect(kind("2024", "2025")).toBe("category");
    expect(kind(new Date(), "2026-01-05T10:00:00Z")).toBe("time");
    expect(kind("2026-01-05", "Later")).toBe("category");
    expect(kind(1, null)).toBe("category");
  });
});

it("a time axis with few days on it names each one once", () => {
  const days = ["2026-03-01", "2026-03-02", "2026-03-03"].map((day, n) => ({ day, n }));
  const { container } = render(<Chart type="line" data={days} x="day" y="n" aria-label="Days" />);
  const labels = [...container.querySelectorAll("svg text")].map((label) => label.textContent).filter((label) => label?.startsWith("Mar"));
  expect(labels).toEqual(["Mar 1", "Mar 2", "Mar 3"]);
});

it("a time axis without room for every time on it names every second or third one, up to the last", () => {
  const weeks = Array.from({ length: 8 }, (_, n) => ({ week: new Date(Date.UTC(2027, 1, 1 + 7 * n)).toISOString().slice(0, 10), n }));
  const { container } = render(<Chart type="line" data={weeks} x="week" y="n" aria-label="Weeks" style={{ width: 400 }} />);
  const labels = [...container.querySelectorAll("svg text")].map((label) => label.textContent).filter((label) => /^(Feb|Mar) /.test(label ?? ""));
  const mondays = weeks.map(({ week }) => new Date(week).toLocaleDateString("en", { month: "short", day: "numeric", timeZone: "UTC" }));
  expect(labels.at(-1)).toBe("Mar 22");
  expect(labels.filter((label) => !mondays.includes(label!))).toEqual([]);
});

it("an axis that counts a few things has no halves", () => {
  const numbers = (props: object, rows: { day: string; done: number; open: number }[]) => {
    const { container, unmount } = render(<Chart data={rows} x="day" y={["done", "open"]} aria-label="Tasks" {...props} />);
    const labels = [...container.querySelectorAll("svg text")].map((label) => label.textContent ?? "").filter((label) => /^[\d.]+$/.test(label));
    unmount();
    return labels;
  };
  const few = [{ day: "Mon", done: 1, open: 2 }, { day: "Tue", done: 0, open: 3 }];
  for (const type of ["bar", "line", "area"]) expect(numbers({ type }, few)).toEqual(["0", "1", "2", "3"]);
  expect(numbers({ stacked: true }, few)).toEqual(["0", "1", "2", "3"]);
  expect(numbers({}, [{ day: "Mon", done: 0.5, open: 2 }])).toContain("0.5");
});

describe("times", () => {
  it("are what the viewer's clock shows", () => {
    const noon = new Date(2026, 0, 5, 12, 30);
    expect(toWallTime(noon)!.toISOString()).toBe("2026-01-05T12:30:00.000Z");
    expect(toWallTime(noon.toISOString())!.toISOString()).toBe("2026-01-05T12:30:00.000Z");
    expect(toWallTime("2026-01-05")!.toISOString()).toBe("2026-01-05T00:00:00.000Z");
    expect([toWallTime("2026"), toWallTime("2026-19-45"), toWallTime(17)]).toEqual([null, null, null]);
  });

  it("are written on an axis with what tells them apart", () => {
    const write = (...times: string[]) => times.map((time) => axisTimeFormat(times.map((text) => new Date(text)), "en")(new Date(time)));
    expect(write("2026-01-01", "2026-02-01")).toEqual(["Jan", "Feb"]);
    expect(write("2025-01-01", "2026-02-01")).toEqual(["Jan 25", "Feb 26"]);
    expect(write("2026-01-05", "2026-01-12")).toEqual(["Jan 5", "Jan 12"]);
    expect(write("2026-01-05T09:00:00Z", "2026-01-05T17:30:00Z")).toEqual(["9:00 AM", "5:30 PM"]);
  });
});

it("writes numbers short on the axis, and in full elsewhere", () => {
  const money = numberFormats({ style: "currency", currency: "USD" }, "en");
  expect([money.axis(12_000), money.full(12_000.5)]).toEqual(["$12K", "$12,000.50"]);
  const plain = numberFormats(undefined, "en");
  expect([plain.axis(1_250_000), plain.full(1_250_000)]).toEqual(["1.3M", "1,250,000"]);
});

it("makes one slice, Other, of what has no color of its own any more", () => {
  const data = [..."abcdefgh"].map((name, index) => ({ name, n: index + 1 }));
  const slices = slicesOf(pointsOf({ data, x: "name", y: "n" }), "en");
  expect(slices.map(({ name, value }) => [name, value])).toEqual([["h", 8], ["g", 7], ["f", 6], ["e", 5], ["d", 4], ["Other", 6]]);
  expect(slices.at(-1)!.rows.map(({ name }) => name)).toEqual(["c", "b", "a"]);
});

describe("Chart", () => {
  it.each(["bar", "line", "area", "donut"] as const)("draws a %s chart, and has its numbers for screen readers", (type) => {
    const { container } = render(<Chart type={type} data={MONTHS} x="month" y={type === "donut" ? "web" : ["web", "app"]} aria-label="Visits" />);
    expect(container.querySelector("svg")!.querySelectorAll("path, rect, circle").length).toBeGreaterThan(1);
    const table = screen.getByRole("table", { name: "Visits" });
    expect(within(table).getAllByRole("row")[1]!.textContent).toContain("1,200");
    expect(container.querySelectorAll(".fl-chart-legend li")).toHaveLength(type === "donut" ? 3 : 2);
  });

  it("needs no legend for one series, and draws stacks, shares and horizontal bars", () => {
    const { container, rerender } = render(<Chart data={MONTHS} x="month" y="web" aria-label="Visits" />);
    expect(container.querySelector(".fl-chart-legend")).toBeNull();
    for (const props of [{ stacked: true }, { stacked: "percent" }, { horizontal: true }, { type: "area", stacked: true }] as const) {
      rerender(<Chart {...props} data={MONTHS} x="month" y={["web", "app"]} aria-label="Visits" />);
      expect(container.querySelectorAll("svg path, svg rect").length).toBeGreaterThan(2);
    }
  });

  it("shows that it is loading, or that there is nothing", () => {
    const { container, rerender } = render(<Chart data={undefined} x="a" y="b" aria-label="Visits" />);
    expect(container.querySelector(".fl-skeleton")).toBeTruthy();
    rerender(<Chart data={[] as { a: string; b: number }[]} x="a" y="b" aria-label="Visits" empty="Nobody came" />);
    expect(screen.getByText("Nobody came")).toBeTruthy();
  });

  it("does not draw again for options that say the same", () => {
    const format = vi.fn((value: number) => `${value}!`);
    const draw = () => <Chart data={MONTHS} x="month" y={["web"]} labels={{ web: "Web" }} format={format} aria-label="Visits" />;
    const { container, rerender } = render(draw());
    const svg = container.querySelector("svg")!.innerHTML;
    rerender(draw());
    expect(container.querySelector("svg")!.innerHTML).toBe(svg);
    expect(screen.getByRole("table").textContent).toContain("1200!");
  });
});

it("draws a sparkline with its gaps", () => {
  render(<Sparkline values={[1, 3, null, 2, 5]} aria-label="Rising" />);
  const path = screen.getByRole("img", { name: "Rising" }).querySelector("path")!.getAttribute("d")!;
  expect(path.match(/[ML]/g)!.join("")).toBe("MLML");
});
