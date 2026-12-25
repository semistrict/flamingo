import { useEffect, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";

/**
 * Follow the live queries `open()` returns, as one: their records together, the least ready of
 * their states, and whether any has more than it shows. Opened again whenever `deps` change.
 */
export function useLive(open, deps) {
  const [state, setState] = useState({ records: [], status: "connecting", truncated: false, error: null });
  useEffect(() => {
    const queries = open();
    const show = () => {
      const all = queries.map((query) => query.getSnapshot());
      const failed = all.find((snapshot) => snapshot.error);
      const waiting = all.find((snapshot) => snapshot.status !== "live");
      setState({
        records: all.flatMap((snapshot) => snapshot.records),
        status: failed ? "error" : (waiting?.status ?? "live"),
        truncated: all.some((snapshot) => snapshot.truncated),
        error: failed?.error ?? null,
      });
    };
    show();
    const stops = queries.map((query) => query.subscribe(show));
    return () => {
      stops.forEach((stop) => stop());
      queries.forEach((query) => query.close());
    };
  }, deps);
  return state;
}

/** Now, again every half minute, so "3m" does not stay "3m". */
export function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function useKeys(onKey, deps) {
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, deps);
}
