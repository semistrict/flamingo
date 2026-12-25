import { useInsertionEffect, useRef, type RefObject } from "react";

/** `value` as of the last render, for code that runs later. */
export function useLatest<T>(value: T): RefObject<T> {
  const latest = useRef(value);
  useInsertionEffect(() => {
    latest.current = value;
  });
  return latest;
}
