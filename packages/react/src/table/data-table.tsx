import { useMemo, useState, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { Button } from "../components/button.tsx";
import { Checkbox } from "../components/checkbox.tsx";
import { Empty } from "../components/empty.tsx";
import { Icon } from "../components/icon.tsx";
import { Table } from "../components/table.tsx";
import { pageLanguage } from "../formats/numbers.ts";
import { resolveColumns, type Column, type DataTableColumn, type TableRow } from "./columns.ts";
import { Body, LoadingBody } from "./body.tsx";
import { ExportButton } from "./export-button.tsx";
import { Pager } from "./pager.tsx";
import { choicesOf, rowsInView, type TableSort, type TableView } from "./rows.ts";
import { Search, ValueFilter } from "./toolbar.tsx";

export interface DataTableProps<Row> {
  /** The rows, such as the `records` of `useLive()`. `undefined` while they load. */
  data: readonly Row[] | undefined;
  columns: readonly DataTableColumn<Row>[];
  /** What the table lists, read aloud. */
  "aria-label"?: string;
  /** What tells a row apart. By default its `id`. */
  getRowId?(row: Row): string;
  /** A search field above the table. A text is its placeholder. */
  search?: boolean | string;
  /** How it is sorted at first. The viewer changes it in the head of the table. */
  defaultSort?: TableSort;
  /** Rows on a page. */
  pageSize?: number;
  /** Makes rows open something, with a click or Enter. */
  onRowClick?(row: Row): void;
  /** Lets the viewer select rows, and shows this above the table while some are: `(rows, clear) => <Button …>`. */
  actions?(rows: Row[], clear: () => void): ReactNode;
  /** The name of a CSV file, `orders.csv`, which a button saves the found rows to. */
  exportAs?: string;
  /** More controls beside the search. */
  toolbar?: ReactNode;
  /** Shown when there are no rows at all. */
  empty?: ReactNode;
  className?: string;
}

const NO_ROWS: never[] = [];

/** Rows of data, which the viewer can sort, search, filter, select and save as a file. */
export function DataTable<Row extends object>({ data, columns: given, pageSize = 50, defaultSort, className, ...props }: DataTableProps<Row>) {
  const language = pageLanguage();
  const [view, setView] = useState<TableView>({ search: "", filters: {}, sort: defaultSort ?? null });
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  const { getRowId } = props;
  const rows = useMemo(() => (data ?? NO_ROWS).map((original, index) => ({ id: getRowId?.(original) ?? ownId(original) ?? String(index), original })), [data, getRowId]);
  const columns = useMemo(() => resolveColumns(given, language).map((column) => ({ ...column, align: alignmentOf(column, rows) })), [given, language, rows]);
  const found = useMemo(() => rowsInView(rows, columns, view, language), [rows, columns, view, language]);

  const pages = Math.max(1, Math.ceil(found.length / pageSize));
  // Rows may have gone since the viewer turned to this page.
  const current = Math.min(page, pages - 1);
  const shown = found.slice(current * pageSize, (current + 1) * pageSize);
  const chosen = props.actions ? rows.filter(({ id }) => selected.has(id)) : NO_ROWS;

  const change = (next: Partial<TableView>) => {
    setView({ ...view, ...next });
    setPage(0);
  };
  const select = (ids: readonly string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) on ? next.add(id) : next.delete(id);
    setSelected(next);
  };
  const clearSelection = () => setSelected(new Set());
  const filters = columns.filter(({ filter }) => filter);
  const narrowed = view.search !== "" || Object.keys(view.filters).length > 0;

  return (
    <div className={classNames("fl-data-table", className)}>
      {chosen.length > 0 ? (
        <div className="fl-data-table-bar" role="toolbar" aria-label="Selected rows">
          <span className="fl-data-table-count">{chosen.length.toLocaleString(language)} selected</span>
          {props.actions!(chosen.map(({ original }) => original), clearSelection)}
          <Button size="sm" variant="ghost" onClick={clearSelection}>
            Clear
          </Button>
        </div>
      ) : props.search || filters.length > 0 || props.toolbar || props.exportAs ? (
        <div className="fl-data-table-bar">
          {props.search ? <Search placeholder={typeof props.search === "string" ? props.search : "Search"} value={view.search} onChange={(search) => change({ search })} /> : null}
          {filters.map((column) => (
            <ValueFilter key={column.id} name={column.header} choices={choicesOf(rows, column, language)} value={view.filters[column.id]} onChange={(value) => change({ filters: withFilter(view.filters, column.id, value) })} />
          ))}
          {props.toolbar}
          {props.exportAs ? <ExportButton filename={props.exportAs} rows={found} columns={columns} disabled={found.length === 0} /> : null}
        </div>
      ) : null}

      {data && rows.length === 0 ? (
        (props.empty ?? <Empty>Nothing here yet</Empty>)
      ) : (
        <Table aria-label={props["aria-label"]} aria-busy={data ? undefined : true}>
          <thead>
            <tr>
              {props.actions ? (
                <th className="fl-table-check">
                  <Checkbox aria-label="Select all" checked={found.length > 0 && found.every(({ id }) => selected.has(id))} onCheckedChange={(on) => select(found.map(({ id }) => id), on)} />
                </th>
              ) : null}
              {columns.map((column) => (
                <Head key={column.id} column={column} sort={view.sort?.id === column.id ? view.sort : null} onSort={(sort) => change({ sort })} />
              ))}
            </tr>
          </thead>
          {data ? (
            <Body rows={shown} columns={columns} selected={props.actions ? selected : null} onSelect={(id, on) => select([id], on)} onRowClick={props.onRowClick} />
          ) : (
            <LoadingBody columns={columns.length + (props.actions ? 1 : 0)} />
          )}
        </Table>
      )}

      {data && rows.length > 0 && found.length === 0 ? (
        <Empty>
          Nothing fits.{" "}
          <Button size="sm" variant="outline" onClick={() => change({ search: "", filters: {} })}>
            Show all
          </Button>
        </Empty>
      ) : null}
      {pages > 1 || narrowed ? <Pager page={current} pages={pages} pageSize={pageSize} found={found.length} all={rows.length} onPage={setPage} /> : null}
    </div>
  );
}

function Head<Row>({ column, sort, onSort }: { column: Column<Row>; sort: TableSort | null; onSort(sort: TableSort | null): void }) {
  const style = { textAlign: column.align, width: column.width };
  if (!column.sortable) return <th style={style}>{column.header}</th>;
  // Up, down, and as it was.
  const next = !sort ? { id: column.id } : sort.desc ? null : { id: column.id, desc: true };
  return (
    <th style={style} aria-sort={sort ? (sort.desc ? "descending" : "ascending") : undefined}>
      <button type="button" className="fl-table-sort" onClick={() => onSort(next)}>
        {column.header}
        <span className={classNames("fl-table-sort-mark", sort && "fl-table-sort-active", sort && !sort.desc && "fl-table-sort-up")}>
          <Icon name="chevron" size={12} />
        </span>
      </button>
    </th>
  );
}

/** Numbers stand under each other at the right. */
function alignmentOf<Row>({ align, value }: Column<Row>, rows: readonly TableRow<Row>[]): Column<Row>["align"] {
  if (align) return align;
  const first = rows.find(({ original }) => value(original) != null);
  return first && typeof value(first.original) === "number" ? "right" : undefined;
}

function ownId(row: object): string | undefined {
  const { id } = row as { id?: unknown };
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
}

function withFilter(filters: TableView["filters"], id: string, value: string | null): TableView["filters"] {
  const { [id]: _before, ...others } = filters;
  return value === null ? others : { ...others, [id]: value };
}
