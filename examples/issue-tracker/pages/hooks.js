/**
 * Thin Preact adapter over `@flamingo/client`'s `LiveQuery` external-store contract.
 * Notice how little glue is needed (~30 lines) once `live()` handles multiplexing,
 * ordering, overflow resync, and gapless reconnects.
 */
import { useEffect, useRef, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";

const EMPTY_SNAPSHOT = Object.freeze({
  status: "connecting",
  records: [],
  byId: new Map(),
  byPath: new Map(),
  seq: 0,
  truncated: false,
  fromCache: false,
  hasPending: false,
  error: null,
});

/**
 * Subscribe a Preact component to any `LiveQuery` returned by `factory()`.
 * Return `null` from `factory()` to pause/skip subscribing (e.g., when no issue is open).
 */
export function useLiveQuery(factory, deps) {
  const [state, setState] = useState(EMPTY_SNAPSHOT);
  const liveRef = useRef(null);

  useEffect(() => {
    const live = factory();
    liveRef.current = live;
    if (!live) {
      setState(EMPTY_SNAPSHOT);
      return;
    }
    setState(live.getSnapshot());
    const unsub = live.subscribe((next) => setState(next));
    return () => {
      unsub();
      live.close();
      liveRef.current = null;
    };
  }, deps);

  return {
    ...state,
    resync: () => liveRef.current?.resync(),
  };
}

/**
 * Register global keyboard shortcuts while ignoring events fired inside editable inputs
 * (unless `allowInInput` is enabled, e.g., for Cmd+K or Escape).
 */
export function useHotkeys(handler, deps) {
  useEffect(() => {
    const onKeyDown = (event) => {
      const target = event.target;
      const inInput =
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.tagName === "FL-SELECT" ||
          target.isContentEditable);
      handler(event, { inInput });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, deps);
}
