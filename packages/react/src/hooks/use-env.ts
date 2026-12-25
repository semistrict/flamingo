import { use } from "react";
import type { FlamingoEnv } from "@flamingo/client";
import { useConnection } from "../app/connection.ts";

/**
 * The site's `env`: `env.CALLER`, `env.DB` and your bindings by name (`env.TRACKER`), one connection
 * for the whole app. The component waits (suspends) until it is there. A binding the viewer may not
 * call is not in it. Type it with your bindings: `useEnv<{ TRACKER: Tracker }>()`.
 */
export function useEnv<Bindings extends object = {}>(): FlamingoEnv<Bindings> {
  return use(useConnection("useEnv()").env.get()) as FlamingoEnv<Bindings>;
}
