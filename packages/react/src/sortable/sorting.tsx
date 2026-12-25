import { move } from "@dnd-kit/helpers";
import { isKeyboardEvent } from "@dnd-kit/dom/utilities";
import { DragDropProvider, type DragDropEventHandlers } from "@dnd-kit/react";
import { useState, type ReactNode } from "react";
import { useAction } from "../hooks/use-action.ts";
import { useLatest } from "../hooks/use-latest.ts";
import { isSamePosition, positionOf, stepFrom, withItemAt, type Columns, type Identified, type Position } from "./arrange.ts";
import { PLUGINS, SENSORS } from "./dragging.ts";
import { directionOf, followToPlace } from "./keyboard.ts";

/** Where an item went: the column, and its neighbors there. */
export interface Move<T extends Identified> {
  column: string;
  previous: T | undefined;
  next: T | undefined;
}

export interface SortingProps<T extends Identified> {
  columns: Columns<T>;
  onMove(item: T, to: Move<T>): unknown;
  /** Says where an item is, to those who cannot see it. */
  describe(position: Position, count: number): string;
  children(columns: Columns<T>): ReactNode;
}

/**
 * Lets people move items, and shows each where it was dropped until `onMove` is done: by then, the items
 * are in their new order, or it has failed and the item goes back.
 */
export function Sorting<T extends Identified>({ columns, onMove, describe, children }: SortingProps<T>) {
  const [position, setPosition] = useState<Position | null>(null);
  const [message, setMessage] = useState("");
  const action = useAction(onMove);
  const shown = withItemAt(columns, position);
  const latest = useLatest({ columns, shown });

  const say = (what: string, columns: Columns<T>, at: Position | null) => at && setMessage(`${what}${describe(at, columns[at.column]!.length)}`);

  const handlers: Pick<DragDropEventHandlers, "onDragStart" | "onDragMove" | "onDragOver" | "onDragEnd"> = {
    onDragStart({ operation: { source, activatorEvent } }, manager) {
      const { shown } = latest.current;
      if (isKeyboardEvent(activatorEvent)) manager.collisionObserver.disable();
      say("Picked up. ", shown, positionOf(shown, String(source?.id)));
    },
    onDragMove(event, manager) {
      if (!isKeyboardEvent(event.nativeEvent)) return;
      // Dnd kit would go to the nearest item in that direction, past an empty column.
      event.preventDefault();
      const { shown } = latest.current;
      const from = positionOf(shown, String(event.operation.source?.id));
      const direction = directionOf(event.by ?? {});
      const next = from && direction && stepFrom(shown, from, direction);
      if (!next || isSamePosition(next, from)) return;
      setPosition(next);
      say("", withItemAt(shown, next), next);
      void followToPlace(manager);
    },
    onDragOver(event) {
      const { shown } = latest.current;
      const id = String(event.operation.source?.id);
      // Its types are of lists that it may change.
      const moved = move(shown as Record<string, T[]>, event);
      const next = positionOf(moved, id);
      if (isSamePosition(next, positionOf(shown, id))) return;
      setPosition(next);
      say("", moved, next);
    },
    onDragEnd({ operation: { source }, canceled }, manager) {
      manager.collisionObserver.enable();
      const { columns, shown } = latest.current;
      const id = String(source?.id);
      const from = positionOf(columns, id);
      const to = positionOf(shown, id);
      if (canceled || !from || !to || isSamePosition(from, to)) {
        setPosition(null);
        say("Not moved. ", columns, from);
        return;
      }
      say("Dropped. ", shown, to);
      setPosition(to);
      const items = shown[to.column]!;
      const move = { column: to.column, previous: items[to.index - 1], next: items[to.index + 1] };
      // Another may have been picked up by then.
      void action.run(items[to.index]!, move).then(() => setPosition((position) => (position === to ? null : position)));
    },
  };

  return (
    <DragDropProvider sensors={SENSORS} plugins={PLUGINS} {...handlers}>
      {children(shown)}
      <span role="status" className="fl-sortable-status">
        {message}
      </span>
    </DragDropProvider>
  );
}
