import { useCallback, useInsertionEffect, useRef, useState } from "react";
import { toFlamingoError, type FlamingoError } from "@flamingo/client";
import { toast } from "../components/toast.tsx";

export interface Action<Args extends unknown[]> {
  /** Run it. Whether it worked: `if (await save.run()) close();`. It never throws. */
  run(...args: Args): Promise<boolean>;
  /** True while any run is under way, for `disabled={save.pending}`. */
  pending: boolean;
  /** Why the last run failed. */
  error: FlamingoError | null;
}

/**
 * Something the viewer does that takes a moment and may fail, such as a write. A failure is shown as a
 * toast, and `success` is one for when it worked. It runs as often as it is called, also at the same
 * time: disable the button while `pending` where once is enough.
 */
export function useAction<Args extends unknown[]>(run: (...args: Args) => unknown, options: { success?: string } = {}): Action<Args> {
  const latest = useRef({ run, options });
  useInsertionEffect(() => {
    latest.current = { run, options };
  });
  const [{ running, error }, setState] = useState<{ running: number; error: FlamingoError | null }>({ running: 0, error: null });

  const start = useCallback(async (...args: Args): Promise<boolean> => {
    setState((state) => ({ running: state.running + 1, error: null }));
    const error = await failureOf(() => latest.current.run(...args));
    setState((state) => ({ running: state.running - 1, error }));
    const { success } = latest.current.options;
    if (error) toast({ title: error.message, variant: "error" });
    else if (success) toast({ title: success, variant: "success" });
    return !error;
  }, []);

  return { run: start, pending: running > 0, error };
}

/** Runs it at once, in the event that called for it: `event.preventDefault()` in there still counts. */
async function failureOf(run: () => unknown): Promise<FlamingoError | null> {
  try {
    await run();
    return null;
  } catch (cause) {
    const error = toFlamingoError(cause);
    // Not a refusal but a bug, whose stack its author needs.
    if (error.code === "INTERNAL_ERROR") console.error(cause);
    return error;
  }
}
