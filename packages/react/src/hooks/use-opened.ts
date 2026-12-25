import { useEffect, useLayoutEffect, useReducer, useSyncExternalStore } from "react";

/** Something to open, follow and close: open while a component shows it. */
export interface Openable<T> {
  /** Does nothing if it is open. */
  open(): void;
  /** It may be opened again after that. */
  close(): void;
  subscribe(listener: () => void): () => void;
  /** The same object until something changed. */
  get(): T;
}

/**
 * The current value of `source`, kept open meanwhile. It opens once React has put the component on the
 * page, never while rendering, and before the browser paints: what is known at once shows at once.
 */
export function useOpened<T>(source: Openable<T>): T {
  const [, renderAgain] = useReducer((count: number) => count + 1, 0);
  useLayoutEffect(() => {
    const before = source.get();
    source.open();
    if (source.get() !== before) renderAgain();
  }, [source]);
  // Not closed by the effect above, which React also undoes while it hides the component because
  // something beside it waits. This one lasts until the component goes.
  useEffect(() => () => source.close(), [source]);
  return useSyncExternalStore(source.subscribe, source.get);
}
