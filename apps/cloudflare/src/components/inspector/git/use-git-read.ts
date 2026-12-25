import { useEffect, useState } from "react";
import { useLatest } from "@flamingo/react/use-latest";
import type { GitReadResult } from "@/server/inspector-fns.ts";

export interface GitRead<T> {
  value: T | null;
  error: string | null;
  /** When the value arrived, for relative times. */
  loadedAt: number;
}

const LOADING = { value: null, error: null, loadedAt: 0 };

/**
 * Read from the site's repository: again when `key` (what is read) changes, dropping the old value,
 * and when `liveVersion` does, keeping it until the new one is here.
 */
export function useGitRead<T>(
  key: string,
  liveVersion: number,
  read: (signal: AbortSignal) => Promise<GitReadResult<T>>,
): GitRead<T> {
  const [state, setState] = useState<GitRead<T> & { key: string }>({ key, ...LOADING });
  const latestRead = useLatest(read);

  useEffect(() => {
    const controller = new AbortController();
    const settle = (value: T | null, error: string | null) => {
      if (!controller.signal.aborted) setState({ key, value, error, loadedAt: Date.now() });
    };
    latestRead.current(controller.signal).then(
      (result) => (result.ok ? settle(result.value, null) : settle(null, result.error)),
      (err: unknown) => settle(null, err instanceof Error ? err.message : String(err)),
    );
    return () => controller.abort();
  }, [key, latestRead, liveVersion]);

  return state.key === key ? state : LOADING;
}
