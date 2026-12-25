import type { Column, TableRow } from "./columns.ts";
import { isMissing, valueOrder } from "./values.ts";

/** The column to sort by, by its `id` or `accessorKey`. */
export interface TableSort {
  id: string;
  desc?: boolean;
}

/** What the viewer asked to see. */
export interface TableView {
  search: string;
  /** The chosen value of each filtered column, as text. */
  filters: Readonly<Record<string, string>>;
  sort: TableSort | null;
}

/** The rows that fit the view, in its order. */
export function rowsInView<Row>(rows: readonly TableRow<Row>[], columns: readonly Column<Row>[], view: TableView, language: string | undefined): TableRow<Row>[] {
  const chosen = columns.filter(({ id }) => view.filters[id] !== undefined);
  const words = view.search.toLocaleLowerCase(language).split(/\s+/).filter(Boolean);
  const found = rows.filter(
    ({ original }) =>
      chosen.every(({ id, text }) => text(original) === view.filters[id]) && (words.length === 0 || hasWords(searchedText(original, columns, language), words)),
  );
  const by = columns.find(({ id }) => id === view.sort?.id);
  return by ? sorted(found, by, view.sort?.desc === true, language) : found;
}

const hasWords = (text: string, words: readonly string[]) => words.every((word) => text.includes(word));

/** Every value as the table writes it, and as it is: `1,204` is found as `1204` too. */
function searchedText<Row>(row: Row, columns: readonly Column<Row>[], language: string | undefined): string {
  const texts = columns.filter(({ hasValue }) => hasValue).flatMap(({ text, value }) => [text(row), String(value(row) ?? "")]);
  return texts.join("\n").toLocaleLowerCase(language);
}

/** Rows without a value come last, whichever way it is sorted. */
function sorted<Row>(rows: TableRow<Row>[], { value }: Column<Row>, desc: boolean, language: string | undefined): TableRow<Row>[] {
  const order = valueOrder(language);
  return rows
    .map((row) => ({ row, value: value(row.original) }))
    .sort((a, b) => {
      const [noA, noB] = [isMissing(a.value), isMissing(b.value)];
      if (noA || noB) return Number(noA) - Number(noB);
      return desc ? order(b.value, a.value) : order(a.value, b.value);
    })
    .map(({ row }) => row);
}

/** The values to filter a column by, as text, in their order. */
export function choicesOf<Row>(rows: readonly TableRow<Row>[], { value, text }: Column<Row>, language: string | undefined): string[] {
  const values = new Map(rows.map(({ original }) => [text(original), value(original)]));
  values.delete("");
  const order = valueOrder(language);
  return [...values].sort(([, a], [, b]) => order(a, b)).map(([label]) => label);
}
