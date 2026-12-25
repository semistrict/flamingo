import { useSyncExternalStore } from "react";

const TICK = 30_000;

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let now = Date.now();

function tick(): void {
  now = Date.now();
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(tick, TICK);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    timer = undefined;
  };
}

function get(): number {
  // While nobody follows it, it stands still.
  if (!listeners.size && Math.abs(Date.now() - now) > 1000) now = Date.now();
  return now;
}

/** The time in milliseconds, new every half minute, for what changes as time passes: `Date.parse(due) < useNow()`. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, get);
}
