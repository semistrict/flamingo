import { CollisionPriority } from "@dnd-kit/abstract";
import { useDroppable } from "@dnd-kit/react";
import type { ReactNode } from "react";
import { reportToAuthor } from "../author-error.ts";
import { classNames } from "../class-names.ts";
import { Skeleton } from "../components/skeleton.tsx";
import type { Columns, Identified } from "./arrange.ts";
import { SortableItem } from "./item.tsx";
import { Sorting } from "./sorting.tsx";

export interface BoardColumn<Id extends string = string> {
  id: Id;
  title: string;
  /** Before the title. */
  icon?: ReactNode;
  /** To the right of the title, such as a button that adds an item. */
  actions?: ReactNode;
}

/** Where an item went. Either neighbor is undefined at an end of the column. */
export interface BoardPlace<T, Id extends string = string> {
  /** The ID of the column. */
  column: Id;
  previous: T | undefined;
  next: T | undefined;
}

export interface BoardProps<T extends Identified, Id extends string = string> {
  "aria-label": string;
  columns: readonly BoardColumn<Id>[];
  /** The items of all columns in their order, such as the records of a query. `undefined` while they load. */
  items: readonly T[] | undefined;
  /** The ID of the column that an item is in: `(task) => task.data.state`. */
  columnOf(item: T): unknown;
  /** What is on an item's card. */
  children(item: T): ReactNode;
  /**
   * Stores the new place, and returns the write: `(task, { column, previous, next }) =>
   * db.collection("tasks").update(task.id, { state: column, rank: rankBetween(previous?.data.rank, next?.data.rank) })`.
   */
  onMove(item: T, place: BoardPlace<T, Id>): unknown;
  /** For those who may only look. */
  disabled?: boolean;
  className?: string;
}

/** Cards in columns, which people drag to another column or into order, by mouse, finger or keyboard. */
export function Board<T extends Identified, const Id extends string = string>({ columns, items, columnOf, children, onMove, disabled = false, className, "aria-label": label }: BoardProps<T, Id>) {
  const keys = new Map(columns.map(({ id }) => [keyOf(id), id]));
  const titleOf = (key: string) => columns.find(({ id }) => id === keys.get(key))?.title ?? "";
  return (
    <Sorting
      columns={inColumns(items ?? [], columns, columnOf)}
      onMove={(item, { column, previous, next }) => onMove(item, { column: keys.get(column)!, previous, next })}
      describe={({ column, index }, count) => `${titleOf(column)}, ${index + 1} of ${count}`}
    >
      {(shown) => (
        <div className={classNames("fl-board", className)} role="group" aria-label={label} aria-busy={!items || undefined}>
          {columns.map((column) => (
            <Column key={column.id} column={column} items={items && shown[keyOf(column.id)]!} disabled={disabled}>
              {children}
            </Column>
          ))}
        </div>
      )}
    </Sorting>
  );
}

/** Dragging knows columns and items by their IDs, so none may have that of another. */
const keyOf = (column: string) => `column:${column}`;

function inColumns<T extends Identified>(items: readonly T[], columns: readonly BoardColumn[], columnOf: (item: T) => unknown): Columns<T> {
  const found: Record<string, T[]> = Object.fromEntries(columns.map(({ id }) => [keyOf(id), []]));
  for (const item of items) {
    const column = found[keyOf(String(columnOf(item)))];
    if (column) column.push(item);
    else reportToAuthor(`<Board> does not show the item ${item.id}: columnOf() gives ${JSON.stringify(columnOf(item))}, and the columns are ${columns.map(({ id }) => id).join(", ")}.`);
  }
  return found;
}

interface ColumnProps<T extends Identified> {
  column: BoardColumn;
  items: readonly T[] | undefined;
  disabled: boolean;
  children(item: T): ReactNode;
}

function Column<T extends Identified>({ column: { id, title, icon, actions }, items, disabled, children }: ColumnProps<T>) {
  const key = keyOf(id);
  // The cards in it come first: it is for the space below them, and for when there are none.
  const { ref, isDropTarget } = useDroppable({ id: key, type: "column", accept: "item", collisionPriority: CollisionPriority.Low, disabled });
  return (
    <section ref={ref} className="fl-board-column" aria-label={title} data-over={isDropTarget || undefined}>
      <header className="fl-board-header">
        {icon}
        <h2 className="fl-board-title">{title}</h2>
        {items ? <span className="fl-board-count">{items.length}</span> : null}
        {actions != null ? <div className="fl-board-actions">{actions}</div> : null}
      </header>
      <ul className="fl-board-items">
        {items ? (
          items.map((item, index) => (
            <SortableItem key={item.id} id={item.id} index={index} column={key} disabled={disabled} className="fl-board-card">
              {children(item)}
            </SortableItem>
          ))
        ) : (
          <li>
            <Skeleton height={56} />
          </li>
        )}
      </ul>
    </section>
  );
}
