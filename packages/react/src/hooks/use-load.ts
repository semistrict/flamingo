import { useCallback, useEffect, useState } from "react";
import type { FlamingoError } from "@flamingo/client";
import { useConnection } from "../app/connection.ts";
import { wantedKey } from "./content-key.ts";
import { explainFailure } from "./explain-failure.ts";
import { useLatest } from "./use-latest.ts";

export interface LoadResult<T> {
  /** What `load` gave for this key. It stays while it is loaded again. */
  data: T | undefined;
  /** Why the last try failed. */
  error: FlamingoError | null;
  /** True while it is asked for, the first time and after `reload()`. */
  loading: boolean;
  /** Ask again. */
  reload(): void;
}

interface Answer<T> {
  key: string;
  round: number;
  data?: T;
  error: FlamingoError | null;
}

/**
 * Something that is asked for once, such as from an outside API: `useLoad(repo, () => github(`/repos/${repo}`))`.
 * It is asked for again when what `key` says changes, or with `reload()`. While `key` is null, undefined
 * or false, nothing is. An answer that comes too late is left out, and `signal` then says so to a `load`
 * of several steps. For the site's own records, `useLive()` also shows every change.
 */
export function useLoad<T>(key: unknown, load: (signal: AbortSignal) => Promise<T> | T): LoadResult<T> {
  const { env } = useConnection("useLoad()");
  const latest = useLatest(load);
  const wanted = wantedKey(key);
  const [round, setRound] = useState(0);
  const [answer, setAnswer] = useState<Answer<T> | null>(null);

  useEffect(() => {
    if (wanted === null) return;
    const stop = new AbortController();
    const show = (next: Pick<Answer<T>, "data" | "error">) => {
      if (stop.signal.aborted) return;
      setAnswer((before) => ({ data: before?.key === wanted ? before.data : undefined, ...next, key: wanted, round }));
    };
    const ask = async () => {
      try {
        const data = await latest.current(stop.signal);
        show({ data, error: null });
      } catch (cause) {
        if (!stop.signal.aborted) show({ error: await explainFailure(cause, env) });
      }
    };
    void ask();
    return () => stop.abort();
  }, [wanted, round, env, latest]);

  const known = answer?.key === wanted ? answer : null;
  const answered = known?.round === round;
  return {
    data: known?.data,
    error: answered ? known.error : null,
    loading: wanted !== null && !answered,
    reload: useCallback(() => setRound((round) => round + 1), []),
  };
}
