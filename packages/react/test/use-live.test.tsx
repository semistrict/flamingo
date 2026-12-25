import { act, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { useLive, useLiveAll, type LiveOptions, type LiveSource } from "../src/index.ts";
import { renderApp } from "./support/render-app.tsx";

const text = () => screen.getByTestId("out").textContent;

/** An app of one query, whose arguments the test changes. */
function liveApp(collection: string | null, options?: LiveOptions) {
  type Query = { collection: string | null; options?: LiveOptions };
  let change!: (next: Query) => void;
  const App = () => {
    const [query, setQuery] = useState<Query>({ collection, options });
    change = setQuery;
    // Written inline, as pages do: a new object on every render.
    const live = useLive<{ title: string }>(query.collection, query.options && { ...query.options });
    return <p data-testid="out">{live.loading ? "loading " : ""}{live.status} {live.records.map((record) => record.data.title).join(",")}</p>;
  };
  return { App, change: (next: Query) => act(async () => change(next)) };
}

describe("useLive", () => {
  it("shows what the query knows, as it changes", async () => {
    const { fake } = await renderApp(liveApp("tasks").App);
    expect(text()).toBe("loading connecting ");
    act(() => fake.queries.opened[0]!.answer());
    expect(text()).toBe("live ");
    act(() => fake.queries.opened[0]!.answer("a", "b"));
    expect(text()).toBe("live a,b");
  });

  it("keeps one subscription for options with the same content", async () => {
    const app = liveApp("tasks", { where: { done: { $eq: false } }, limit: 5 });
    const { fake } = await renderApp(app.App);
    await app.change({ collection: "tasks", options: { limit: 5, where: { done: { $eq: false } } } });
    expect(fake.queries.opened).toHaveLength(1);
  });

  it("follows another collection, and lets go of the first", async () => {
    const app = liveApp("tasks");
    const { fake } = await renderApp(app.App);
    act(() => fake.queries.opened[0]!.answer("a"));
    await app.change({ collection: "notes" });
    expect(text()).toBe("loading connecting ");
    expect(fake.queries.open).toEqual(["notes"]);
  });

  it("keeps what is shown while a query with another limit loads", async () => {
    const app = liveApp("tasks", { limit: 1 });
    const { fake } = await renderApp(app.App);
    act(() => fake.queries.opened[0]!.answer("a"));
    await app.change({ collection: "tasks", options: { limit: 2 } });
    expect(text()).toBe("live a");
    act(() => fake.queries.opened[1]!.answer("a", "b"));
    expect(text()).toBe("live a,b");
  });

  it("does not bring back what it kept once the viewer may no longer see it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = liveApp("tasks", { limit: 1 });
    const { fake } = await renderApp(app.App);
    act(() => fake.queries.opened[0]!.answer("a"));
    await app.change({ collection: "tasks", options: { limit: 2 } });
    const more = fake.queries.opened[1]!;
    act(() => more.fail("Not yours."));
    expect(text()).toBe("error ");
    act(() => more.set({ status: "reconnecting", error: null }));
    expect(text()).toBe("loading reconnecting ");
    // Nor in a query that takes the place of that one.
    await app.change({ collection: "tasks", options: { limit: 3 } });
    expect(text()).toBe("loading reconnecting ");
  });

  it("closes when the component goes", async () => {
    const { fake, unmount } = await renderApp(liveApp("tasks").App);
    await act(async () => unmount());
    expect(fake.queries.open).toEqual([]);
    expect(fake.queries.opened[0]!.listeners.size).toBe(0);
  });

  it("subscribes once in StrictMode", async () => {
    const { fake } = await renderApp(liveApp("tasks").App, { strict: true });
    expect(fake.queries.opened).toHaveLength(1);
    act(() => fake.queries.opened[0]!.answer("a"));
    expect(text()).toBe("live a");
  });

  it("follows nothing for null, and is not loading", async () => {
    const app = liveApp(null);
    const { fake } = await renderApp(app.App);
    expect(text()).toBe("closed ");
    expect(fake.queries.opened).toEqual([]);
    await app.change({ collection: "tasks" });
    expect(fake.queries.open).toEqual(["tasks"]);
  });

  it("reads groups and trees", async () => {
    const App = () => {
      useLive("comments", { scope: "group" });
      useLive("tasks", { scope: "tree", limit: 3 });
      return null;
    };
    const { fake } = await renderApp(App);
    expect(fake.queries.opened.map(({ path, options }) => [path, options])).toEqual([
      ["group:comments", {}],
      ["tree:tasks", { limit: 3 }],
    ]);
  });

  it("gives the error, reports it once, and asks again on resync", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    let resync!: () => void;
    const App = () => {
      const live = useLive("tasks");
      resync = live.resync;
      return <p data-testid="out">{live.error?.message} {String(live.loading)}</p>;
    };
    const { fake } = await renderApp(App);
    const query = fake.queries.opened[0]!;
    act(() => query.fail("Not yours."));
    act(() => query.set({}));
    expect(text()).toBe("Not yours. false");
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![0]).toContain('"tasks" failed: Not yours.');
    act(() => resync());
    expect(query.resyncs).toBe(1);
  });

  it("gives options no query can have as an error, and recovers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = liveApp("tasks", { limit: -1 });
    await renderApp(app.App);
    expect(text()).toBe("error ");
    await app.change({ collection: "tasks", options: { limit: 1 } });
    expect(text()).toBe("loading connecting ");
  });

  it("says what to write when the collection is missing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await renderApp(() => {
      useLive(undefined as unknown as string);
      return null;
    });
    expect(screen.getByRole("alert").textContent).toContain('useLive() takes the path of a collection, such as "tasks", or null');
  });
});

describe("useLiveAll", () => {
  it("is loading until all have answered, and keeps their order", async () => {
    let change!: (sources: LiveSource[]) => void;
    const App = () => {
      const [sources, setSources] = useState<LiveSource[]>([{ collection: "a" }, { collection: "b" }]);
      change = setSources;
      const live = useLiveAll<{ title: string }>(sources);
      return <p data-testid="out">{live.loading ? "loading " : ""}{live.records.map((record) => record.path).join(",")}</p>;
    };
    const { fake } = await renderApp(App);
    act(() => fake.queries.opened[1]!.answer("2"));
    expect(text()).toBe("loading b/2");
    act(() => fake.queries.opened[0]!.answer("1"));
    expect(text()).toBe("a/1,b/2");

    // One that stays in the list keeps its subscription and its records.
    await act(async () => change([{ collection: "b" }, { collection: "c" }]));
    expect(text()).toBe("loading b/2");
    expect(fake.queries.opened.map((query) => query.path)).toEqual(["a", "b", "c"]);
    expect(fake.queries.open).toEqual(["b", "c"]);
  });
});
