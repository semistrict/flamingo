import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../src/index.ts";
import { DataTable, type DataTableColumn } from "../src/table/index.ts";
import { renderApp } from "./support/render-app.tsx";

const ORDERS = [
  { id: "a", data: { customer: "Zoë", total: 1204.5, state: "paid", dueDate: "2026-03-01" } },
  { id: "b", data: { customer: "Item 10", total: 9, state: "open", dueDate: "2026-02-01" } },
  { id: "c", data: { customer: "item 9", total: 80, state: "open", dueDate: null } },
];
type Order = (typeof ORDERS)[number];
const COLUMNS: DataTableColumn<Order>[] = [
  { accessorKey: "data.customer" },
  { accessorKey: "data.total", header: "Total", format: { style: "currency", currency: "EUR" } },
  { accessorKey: "data.state", header: "State", filter: true },
  { accessorKey: "data.dueDate" },
];

const rows = () => screen.getAllByRole("row").slice(1).map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
const customers = () => rows().map(([customer]) => customer);

describe("DataTable", () => {
  it("writes fields of fields, numbers and days as people do", () => {
    render(<DataTable data={ORDERS} columns={COLUMNS} aria-label="Orders" />);
    expect(screen.getByRole("table", { name: "Orders" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader").map(({ textContent }) => textContent)).toEqual(["Customer", "Total", "State", "Due date"]);
    expect(rows()[0]).toEqual(["Zoë", "€1,204.50", "paid", "Mar 1, 2026"]);
    expect(screen.getByRole("columnheader", { name: "Total" }).style.textAlign).toBe("right");
  });

  it("sorts up, down and back, with what has no value last", async () => {
    render(<DataTable data={ORDERS} columns={COLUMNS} />);
    const user = userEvent.setup();
    const head = screen.getByRole("columnheader", { name: "Customer" });
    await user.click(within(head).getByRole("button"));
    expect(customers()).toEqual(["item 9", "Item 10", "Zoë"]);
    expect(head.getAttribute("aria-sort")).toBe("ascending");
    await user.click(within(head).getByRole("button"));
    expect(customers()).toEqual(["Zoë", "Item 10", "item 9"]);
    await user.click(within(head).getByRole("button"));
    expect(customers()).toEqual(["Zoë", "Item 10", "item 9"]);
    expect(head.getAttribute("aria-sort")).toBeNull();

    const due = within(screen.getByRole("columnheader", { name: "Due date" })).getByRole("button");
    await user.click(due);
    expect(customers()).toEqual(["Item 10", "Zoë", "item 9"]);
    await user.click(due);
    expect(customers()).toEqual(["Zoë", "Item 10", "item 9"]);
  });

  it("searches all columns for all words, as they are written and as they are", async () => {
    render(<DataTable data={ORDERS} columns={COLUMNS} search="Search orders" />);
    const user = userEvent.setup();
    const search = screen.getByRole("searchbox", { name: "Search orders" });
    for (const [text, found] of [["open ITEM", ["Item 10", "item 9"]], ["1,204", ["Zoë"]], ["1204.5", ["Zoë"]], ["feb", ["Item 10"]]] as const) {
      await user.clear(search);
      await user.type(search, text);
      expect(customers(), text).toEqual(found);
    }
    expect(screen.getByRole("status").textContent).toBe("1 (3 in all)");
    await user.type(search, "nothing");
    await user.click(screen.getByRole("button", { name: "Show all" }));
    expect(customers()).toHaveLength(3);
  });

  it("filters a column by its values", async () => {
    render(<DataTable data={ORDERS} columns={COLUMNS} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "State" }));
    expect(screen.getAllByRole("option").map(({ textContent }) => textContent)).toEqual(["State: all", "open", "paid"]);
    await user.click(screen.getByRole("option", { name: "paid" }));
    expect(customers()).toEqual(["Zoë"]);
  });

  it("pages, and stays on a page that is there", async () => {
    const many = Array.from({ length: 25 }, (_, index) => ({ id: index, name: `Row ${index + 1}` }));
    const columns = [{ accessorKey: "name" }];
    const { rerender } = render(<DataTable data={many} columns={columns} pageSize={10} />);
    const user = userEvent.setup();
    const next = () => screen.getByRole("button", { name: "Next page" });
    await user.click(next());
    await user.click(next());
    expect(customers()).toEqual(["Row 21", "Row 22", "Row 23", "Row 24", "Row 25"]);
    expect(screen.getByRole("status").textContent).toBe("21–25 of 25");
    expect((next() as HTMLButtonElement).disabled).toBe(true);
    // Live data: another list each time, and shorter.
    rerender(<DataTable data={many.slice(0, 12)} columns={[...columns]} pageSize={10} />);
    expect(customers()).toEqual(["Row 11", "Row 12"]);
  });

  it("selects rows for something to be done with them, as long as they are there", async () => {
    const remove = vi.fn();
    const App = ({ data }: { data: Order[] }) => <DataTable data={data} columns={COLUMNS} actions={(chosen, clear) => <Button onClick={() => (remove(chosen.map(({ id }) => id)), clear())}>Delete</Button>} />;
    const { rerender } = render(<App data={ORDERS} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("checkbox", { name: "Select all" }));
    expect(screen.getByRole("toolbar").textContent).toContain("3 selected");
    rerender(<App data={ORDERS.slice(1)} />);
    expect(screen.getByRole("toolbar").textContent).toContain("2 selected");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(remove).toHaveBeenCalledWith(["b", "c"]);
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("opens a row with a click and Enter, but not from a control in it", async () => {
    const open = vi.fn();
    const other = vi.fn();
    const more = { id: "more", cell: () => <DropdownMenu><DropdownMenuTrigger render={<Button size="icon" aria-label="More" />}>…</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem onClick={other}>Rename</DropdownMenuItem></DropdownMenuContent></DropdownMenu> };
    render(<DataTable data={ORDERS} columns={[...COLUMNS, more]} onRowClick={({ id }) => open(id)} />);
    const user = userEvent.setup();
    await user.click(screen.getByText("Zoë"));
    expect(open.mock.calls).toEqual([["a"]]);
    await user.click(screen.getAllByRole("button", { name: "More" })[1]!);
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    expect(other).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    screen.getAllByRole("row")[2]!.focus();
    await user.keyboard("{Enter}");
    expect(open.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("saves the rows that were found, with their values", async () => {
    const App = () => <DataTable data={ORDERS} columns={[...COLUMNS, { id: "actions", cell: () => "Edit" }]} search exportAs="orders.csv" />;
    const { fake } = await renderApp(App);
    const download = vi.fn(async (_data: string, _name: string) => {});
    Object.assign(fake.client.site, { download });
    const user = userEvent.setup();
    await user.type(screen.getByRole("searchbox"), "zoë");
    await user.click(screen.getByRole("button", { name: "Export" }));
    expect(download.mock.calls[0]!.slice(0, 2)).toEqual(["\uFEFFCustomer,Total,State,Due date\r\nZoë,1204.5,paid,2026-03-01\r\n", "orders.csv"]);
  });

  it("shows that it loads, and that there is nothing", () => {
    const { rerender } = render(<DataTable data={undefined} columns={COLUMNS} />);
    expect(screen.getByRole("table").getAttribute("aria-busy")).toBe("true");
    rerender(<DataTable data={[]} columns={COLUMNS} empty="No orders" />);
    expect(screen.getByText("No orders")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
