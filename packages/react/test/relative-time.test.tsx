import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelativeTime, useNow } from "../src/index.ts";
import { renderApp } from "./support/render-app.tsx";

const NOW = Date.parse("2026-06-15T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

beforeEach(() => {
  document.documentElement.lang = "en";
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => vi.useRealTimers());

describe("RelativeTime", () => {
  const says = async (at: string | number | Date | null) => {
    const { container, unmount } = await renderApp(() => <RelativeTime at={at} />);
    const text = container.querySelector("time")?.textContent ?? null;
    unmount();
    return text;
  };

  it("says how long ago, or how soon", async () => {
    expect(await says(NOW)).toBe("now");
    expect(await says(NOW + 20_000)).toBe("now");
    expect(await says(new Date(NOW - 50_000))).toBe("1m ago");
    expect(await says("2026-06-15T11:57:00Z")).toBe("3m ago");
    expect(await says(NOW - 59.6 * MINUTE)).toBe("1h ago");
    expect(await says(NOW + 2 * HOUR)).toBe("in 2h");
    expect(await says(NOW - 23.8 * HOUR)).toBe("yesterday");
    expect(await says(NOW - 72 * HOUR)).toBe("3d ago");
  });

  it("gives the date of what is far away", async () => {
    expect(await says("2026-01-05T12:00:00Z")).toBe("Jan 5");
    expect(await says("2024-01-05T12:00:00Z")).toBe("Jan 5, 2024");
  });

  it("shows nothing without a time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await says(null)).toBeNull();
    expect(await says("soon")).toBeNull();
  });

  it("keeps up", async () => {
    const { container } = await renderApp(() => <RelativeTime at={NOW} title="when" />);
    act(() => vi.advanceTimersByTime(3 * MINUTE));
    const time = container.querySelector("time")!;
    expect(time.textContent).toBe("3m ago");
    expect(time.dateTime).toBe("2026-06-15T12:00:00.000Z");
    expect(time.title).toBe("when");
  });
});

it("useNow() starts at the present, however long nobody asked", async () => {
  const App = () => <p>{useNow()}</p>;
  (await renderApp(App)).unmount();
  vi.advanceTimersByTime(HOUR);
  const { container } = await renderApp(App);
  expect(container.querySelector("p")!.textContent).toBe(String(NOW + HOUR));
});
