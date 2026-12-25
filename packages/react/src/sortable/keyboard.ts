import type { DragDropManager } from "@dnd-kit/dom";
import { isSortable } from "@dnd-kit/dom/sortable";
import { DOMRectangle, scrollIntoViewIfNeeded } from "@dnd-kit/dom/utilities";
import type { Direction } from "./arrange.ts";

/** Where an arrow key points: dnd kit tells only by how many pixels it would move something. */
export const directionOf = ({ x = 0, y = 0 }: { x?: number; y?: number }): Direction | null =>
  x < 0 ? "left" : x > 0 ? "right" : y < 0 ? "up" : y > 0 ? "down" : null;

/** Puts what is dragged by keyboard over its new place, once React shows it there. */
export async function followToPlace(manager: DragDropManager): Promise<void> {
  await manager.renderer.rendering;
  const { source, shape } = manager.dragOperation;
  const place = isSortable(source) ? source.sortable.target : undefined;
  if (!place || !shape) return;
  scrollIntoViewIfNeeded(place);
  const [from, to] = [shape.current.center, new DOMRectangle(place).center];
  await manager.actions.move({ by: { x: to.x - from.x, y: to.y - from.y } });
}
