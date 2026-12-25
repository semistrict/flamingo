import { screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Board, rankBetween, SortableList } from "../src/sortable/index.ts";
import { renderApp } from "./support/render-app.tsx";
import { positionOf, stepFrom, withItemAt, type Direction } from "../src/sortable/arrange.ts";

describe("rankBetween", () => {
  it("sorts before, between and after what is there", () => {
    const first = rankBetween(null, undefined);
    const last = rankBetween(first, null);
    const middle = rankBetween(first, last);
    const top = rankBetween(undefined, first);
    expect([last, middle, top, first].sort()).toEqual([top, first, middle, last]);
  });

  it("always has room, and stays short at an end", () => {
    let [low, high] = [rankBetween(null, null), rankBetween(rankBetween(null, null), null)];
    for (let i = 0; i < 200; i += 1) {
      const between = rankBetween(low, high);
      expect(low < between && between < high).toBe(true);
      if (i % 2) low = between;
      else high = between;
    }
    let end = high;
    for (let i = 0; i < 5000; i += 1) end = rankBetween(end, null);
    expect(end.length).toBeLessThan(high.length + 4);
  });

  it("puts one just after two of the same rank", () => {
    const rank = rankBetween(null, null);
    const after = rankBetween(rank, rank);
    expect(after > rank && after < rankBetween(rank, null)).toBe(true);
  });

  it.each([["1", null], [3 as unknown as string, null]])("says how to begin when a rank is not its own: %j", (previous, next) => {
    expect(() => rankBetween(previous, next)).toThrow(/Give each record one, in order/);
  });
});

describe("moving an item", () => {
  const columns = { todo: [{ id: "a" }, { id: "b" }], done: [{ id: "c" }] };
  const ids = (shown: Readonly<Record<string, readonly { id: string }[]>>) => Object.fromEntries(Object.entries(shown).map(([column, items]) => [column, items.map(({ id }) => id).join("")]));

  it("puts it elsewhere in its column or in another", () => {
    expect(ids(withItemAt(columns, { id: "a", column: "todo", index: 1 }))).toEqual({ todo: "ba", done: "c" });
    expect(ids(withItemAt(columns, { id: "a", column: "done", index: 1 }))).toEqual({ todo: "b", done: "ca" });
    expect(positionOf(columns, "c")).toEqual({ id: "c", column: "done", index: 0 });
  });

  it("goes one place or one column at a time by keyboard, into empty columns too", () => {
    const columns = { todo: [{ id: "a" }, { id: "b" }], doing: [], done: [{ id: "c" }] };
    const step = (id: string, direction: Direction) => {
      const { column, index } = stepFrom(columns, positionOf(columns, id)!, direction);
      return `${column} ${index}`;
    };
    expect([step("a", "down"), step("b", "down"), step("b", "up"), step("a", "up")]).toEqual(["todo 1", "todo 1", "todo 0", "todo 0"]);
    expect([step("b", "right"), step("c", "left"), step("a", "left"), step("c", "right")]).toEqual(["doing 0", "doing 0", "todo 0", "done 0"]);
  });

  it("leaves all as it is once the item or the column is gone", () => {
    expect(withItemAt(columns, { id: "x", column: "todo", index: 0 })).toBe(columns);
    expect(withItemAt(columns, { id: "a", column: "x", index: 0 })).toBe(columns);
  });
});

const tasks = [
  { id: "1", data: { title: "Paint", state: "todo" } },
  { id: "2", data: { title: "Sand", state: "done" } },
  { id: "3", data: { title: "Measure", state: "todo" } },
];

describe("SortableList", () => {
  it("shows the items in their order, each with a handle", async () => {
    await renderApp(() => <SortableList aria-label="Tasks" items={tasks} onMove={() => {}}>{(task) => task.data.title}</SortableList>);
    const items = within(screen.getByRole("list", { name: "Tasks" })).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual(["Paint", "Sand", "Measure"]);
    expect(within(items[0]!).getByRole("button", { name: "Move" })).toBeTruthy();
  });

  it("has no handles where one may only look, and says when it is empty", async () => {
    const { unmount } = await renderApp(() => <SortableList aria-label="Tasks" items={tasks} onMove={() => {}} disabled>{(task) => task.data.title}</SortableList>);
    expect(screen.queryByRole("button")).toBeNull();
    unmount();
    await renderApp(() => <SortableList aria-label="Tasks" items={[]} onMove={() => {}} empty="Nothing to do">{() => null}</SortableList>);
    expect(screen.getByText("Nothing to do")).toBeTruthy();
  });
});

describe("Board", () => {
  const columns = [{ id: "todo", title: "To do" }, { id: "done", title: "Done", actions: <button>Add</button> }];
  const board = (items: typeof tasks | undefined) => () => (
    <Board aria-label="Tasks" columns={columns} items={items} columnOf={(task) => task.data.state} onMove={() => {}}>
      {(task) => task.data.title}
    </Board>
  );

  it("shows each item in its column", async () => {
    await renderApp(board(tasks));
    const inColumn = (name: string) => within(screen.getByRole("region", { name })).getAllByRole("listitem").map((item) => item.textContent);
    expect(inColumn("To do")).toEqual(["Paint", "Measure"]);
    expect(inColumn("Done")).toEqual(["Sand"]);
    expect(within(screen.getByRole("region", { name: "Done" })).getByRole("button", { name: "Add" })).toBeTruthy();
  });

  it("shows that it is loading", async () => {
    await renderApp(board(undefined));
    expect(screen.getByRole("group", { name: "Tasks" }).getAttribute("aria-busy")).toBe("true");
  });

  it("tells its author of an item that is in no column", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await renderApp(board([{ id: "9", data: { title: "Lost", state: "someday" } }]));
    expect(error).toHaveBeenCalledWith(expect.stringContaining('columnOf() gives "someday", and the columns are todo, done'));
    error.mockRestore();
  });
});
