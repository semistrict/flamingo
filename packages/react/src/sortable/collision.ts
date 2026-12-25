import type { CollisionDetector } from "@dnd-kit/abstract";
import { defaultCollisionDetection } from "@dnd-kit/collision";

/**
 * Finds the items of a column that something is dragged over: none while the pointer is over another
 * column. The dragged card may then still touch those it came from, which would keep it from an empty column.
 */
export const overItemOf = (column: string): CollisionDetector => (input) => {
  const { x } = input.dragOperation.position.current;
  const droppables = [...(input.droppable.manager?.registry.droppables ?? [])];
  const pointed = droppables.find(({ type, shape }) => type === "column" && shape && shape.boundingRectangle.left <= x && x <= shape.boundingRectangle.right);
  return pointed && pointed.id !== column ? null : defaultCollisionDetection(input);
};
