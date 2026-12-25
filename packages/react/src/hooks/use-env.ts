import { use, useSyncExternalStore } from "react";
import type { FlamingoEnv } from "@flamingo/client";
import { useConnection } from "../app/connection.ts";

/**
 * The site's `env`: `env.CALLER`, `env.DB` and your bindings by name (`env.TRACKER`), one connection
 * for the whole app. The component waits (suspends) until it is there. A binding the viewer may not
 * call is not in it. Type it with your bindings: `useEnv<{ TRACKER: Tracker }>()`.
 *
 * When the connection breaks, objects you got from a binding and callbacks you gave it are gone, and
 * your component renders with a new `env`: make them in an effect or a `useMemo` that depends on `env`.
 */
export function useEnv<Bindings extends object = {}>(): FlamingoEnv<Bindings> {
  const { env } = useConnection("useEnv()");
  return use(useSyncExternalStore(env.subscribe, env.get)) as FlamingoEnv<Bindings>;
}
