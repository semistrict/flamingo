import type { ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { Skeleton } from "../components/skeleton.tsx";
import type { Identified } from "./arrange.ts";
import { SortableItem } from "./item.tsx";
import { Sorting } from "./sorting.tsx";

/** The new neighbors of an item. Either is undefined at an end of the list. */
export interface SortablePlace<T> {
  previous: T | undefined;
  next: T | undefined;
}

export interface SortableListProps<T extends Identified> {
  "aria-label": string;
  /** The items in their order, such as the records of a query. `undefined` while they load. */
  items: readonly T[] | undefined;
  /** What is in an item. */
  children(item: T): ReactNode;
  /**
   * Stores the new place, and returns the write: `(task, { previous, next }) =>
   * db.collection("tasks").update(task.id, { rank: rankBetween(previous?.data.rank, next?.data.rank) })`.
   */
  onMove(item: T, place: SortablePlace<T>): unknown;
  /** For those who may only look. */
  disabled?: boolean;
  /** Shown when there are no items. */
  empty?: ReactNode;
  className?: string;
}

const ALL = "all";

/** A list whose items people drag into order, by mouse, finger or keyboard. */
export function SortableList<T extends Identified>({ items, children, onMove, disabled = false, empty, className, "aria-label": label }: SortableListProps<T>) {
  if (!items) return <Loading />;
  if (items.length === 0 && empty != null) return empty;
  return (
    <Sorting columns={{ [ALL]: items }} onMove={(item, { previous, next }) => onMove(item, { previous, next })} describe={({ index }, count) => `${index + 1} of ${count}`}>
      {({ [ALL]: shown }) => (
        <ul className={classNames("fl-sortable", className)} aria-label={label}>
          {shown!.map((item, index) => (
            <SortableItem key={item.id} id={item.id} index={index} column={ALL} disabled={disabled} className="fl-sortable-row">
              {children(item)}
            </SortableItem>
          ))}
        </ul>
      )}
    </Sorting>
  );
}

function Loading() {
  return (
    <div className="fl-sortable" aria-busy="true">
      {[1, 2, 3].map((row) => (
        <Skeleton key={row} height={42} />
      ))}
    </div>
  );
}
