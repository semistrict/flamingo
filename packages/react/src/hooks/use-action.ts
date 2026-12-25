import { useCallback, useState } from "react";
import type { FlamingoError } from "@flamingo/client";
import { useConnection } from "../app/connection.ts";
import { toast, type ToastOptions } from "../components/toast.tsx";
import { explainFailure } from "./explain-failure.ts";
import { useLatest } from "./use-latest.ts";

export interface Action<Args extends unknown[]> {
  /** Run it. Whether it worked: `if (await save.run()) close();`. It never throws. */
  run(...args: Args): Promise<boolean>;
  /** True while any run is under way, for `disabled={save.pending}`. */
  pending: boolean;
  /** Why the last run failed. */
  error: FlamingoError | null;
}

export interface ActionOptions<Result = unknown> {
  /** A toast for when it worked, or a function that makes it from what `run` gave: `(issue) => `Created #${issue.number}``. */
  success?: string | ToastOptions | ((result: Result) => string | ToastOptions | null | undefined);
  /** `false` leaves out the toast for a failure, where the page shows `error` itself, such as in a form. */
  errorToast?: boolean;
}

/**
 * Something the viewer does that takes a moment and may fail, such as a write. A failure is shown as a
 * toast, and `success` is one for when it worked. It runs as often as it is called, also at the same
 * time: disable the button while `pending` where once is enough.
 */
export function useAction<Args extends unknown[], Result>(run: (...args: Args) => Result, options: ActionOptions<Awaited<Result>> = {}): Action<Args> {
  const { env } = useConnection("useAction()");
  const latest = useLatest({ run, options });
  const [{ running, error }, setState] = useState<{ running: number; error: FlamingoError | null }>({ running: 0, error: null });

  const start = useCallback(async (...args: Args): Promise<boolean> => {
    setState((state) => ({ running: state.running + 1, error: null }));
    let error: FlamingoError | null = null;
    try {
      // At once, in the event that called for it: `event.preventDefault()` in there still counts.
      const result = await latest.current.run(...args);
      const { success } = latest.current.options;
      const message = typeof success === "function" ? success(result) : success;
      if (message) toast({ variant: "success", ...(typeof message === "string" ? { title: message } : message) });
    } catch (cause) {
      error = await explainFailure(cause, env);
      if (latest.current.options.errorToast !== false) toast({ title: error.message, variant: "error" });
    }
    setState((state) => ({ running: state.running - 1, error }));
    return !error;
  }, [env, latest]);

  return { run: start, pending: running > 0, error };
}
