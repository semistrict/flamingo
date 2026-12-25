/** An item by its ID: a record of `useLive()` is one. */
export interface Identified {
  id: string;
}

/** The items of each column, in order. */
export type Columns<T extends Identified> = Readonly<Record<string, readonly T[]>>;

/** Where an item is, or is to go. */
export interface Position {
  id: string;
  column: string;
  index: number;
}

export function positionOf<T extends Identified>(columns: Columns<T>, id: string): Position | null {
  for (const [column, items] of Object.entries(columns)) {
    const index = items.findIndex((item) => item.id === id);
    if (index >= 0) return { id, column, index };
  }
  return null;
}

/** `columns` with one item elsewhere. The others stay as they are now, whatever has changed since the move began. */
export function withItemAt<T extends Identified>(columns: Columns<T>, position: Position | null): Columns<T> {
  const from = position && positionOf(columns, position.id);
  if (!from || !columns[position.column]) return columns;
  const item = columns[from.column]![from.index]!;
  const without = { ...columns, [from.column]: columns[from.column]!.filter(({ id }) => id !== item.id) };
  return { ...without, [position.column]: without[position.column]!.toSpliced(position.index, 0, item) };
}

export const isSamePosition = (a: Position | null, b: Position | null): boolean => a?.id === b?.id && a?.column === b?.column && a?.index === b?.index;
