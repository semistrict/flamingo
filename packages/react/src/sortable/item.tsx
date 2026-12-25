import { useSortable } from "@dnd-kit/react/sortable";
import { GripVertical } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { overItemOf } from "./collision.ts";

export interface SortableItemProps {
  id: string;
  index: number;
  column: string;
  /** Whether it stays where it is. */
  disabled: boolean;
  className: string;
  children: ReactNode;
}

/** One item, and the handle to move it by. */
export function SortableItem({ disabled, ...props }: SortableItemProps) {
  // To dnd kit, an item that cannot be moved is still a button, one that does nothing.
  return disabled ? <FixedItem {...props} /> : <MovableItem {...props} />;
}

type ItemProps = Omit<SortableItemProps, "disabled">;

function FixedItem({ className, children }: ItemProps) {
  return (
    <li className={classNames("fl-sortable-item", className)} data-fixed="">
      <div className="fl-sortable-content">{children}</div>
    </li>
  );
}

function MovableItem({ id, index, column, className, children }: ItemProps) {
  const collisionDetector = useMemo(() => overItemOf(column), [column]);
  const { ref, handleRef, isDragSource } = useSortable({ id, index, group: column, type: "item", accept: "item", collisionDetector });
  return (
    <li ref={ref} className={classNames("fl-sortable-item", className)} data-dragging={isDragSource || undefined}>
      <button ref={handleRef} type="button" className="fl-sortable-handle" aria-label="Move">
        <GripVertical size={14} aria-hidden="true" />
      </button>
      <div className="fl-sortable-content">{children}</div>
    </li>
  );
}
