import { useEffect, useState } from "react";
import type { FlamingoError } from "@flamingo/client";
import { useConnection } from "../app/connection.ts";
import { wantedKey } from "./content-key.ts";
import { explainFailure } from "./explain-failure.ts";
import { useEnv } from "./use-env.ts";
import { useLatest } from "./use-latest.ts";

export interface WatchResult<T> {
  /** What the binding pushed last. */
  data: T | undefined;
  /** Why it could not be followed. */
  error: FlamingoError | null;
  /** True until it first pushed something. */
  loading: boolean;
}

/** What a binding's method gives that calls a callback until told to stop. */
export interface Watching {
  close(): unknown;
}

interface Pushed<T> {
  key: string;
  data?: T;
  /** Which connection it is about. */
  env: object;
  error: FlamingoError | null;
}

/**
 * What a binding pushes to a callback, as it is now and as it changes:
 * `const { data: polls } = useWatch("polls", (push) => env.POLLS.watch(push))`. The binding's method
 * calls `push` with each new value, and gives an object whose `close()` ends that. It is followed anew
 * when what `key` says changes and after a lost connection, and closed with the component. While `key`
 * is null, undefined or false, nothing is followed.
 */
export function useWatch<T>(key: unknown, watch: (push: (value: T) => void) => Watching | PromiseLike<Watching>): WatchResult<T> {
  const { env: source } = useConnection("useWatch()");
  const env = useEnv();
  const latest = useLatest(watch);
  const wanted = wantedKey(key);
  const [pushed, setPushed] = useState<Pushed<T> | null>(null);

  useEffect(() => {
    if (wanted === null) return;
    let open = true;
    const following = (async () =>
      latest.current((data) => {
        if (open) setPushed({ key: wanted, data, env, error: null });
      }))();
    following.catch(async (cause: unknown) => {
      if (!open) return;
      const error = await explainFailure(cause, source);
      if (open) setPushed((before) => ({ data: before?.key === wanted ? before.data : undefined, key: wanted, env, error }));
    });
    return () => {
      open = false;
      // It may not have begun yet, and has ended already if the connection has.
      following.then((watching) => watching.close()).catch(() => {});
    };
  }, [wanted, env, source, latest]);

  const known = pushed?.key === wanted ? pushed : null;
  // What went wrong on a connection that was replaced since is over.
  const error = known?.env === env ? known.error : null;
  return { data: known?.data, error, loading: wanted !== null && !error && known?.data === undefined };
}
