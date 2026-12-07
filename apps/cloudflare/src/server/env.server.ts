import { env, exports } from "cloudflare:workers";
import { withDurableObjects, type Env } from "@/env.ts";

/** The Worker's {@link Env} in a server function, which the Worker's fetch handler does not pass it. */
export function serverFnEnv(): Env {
  return withDurableObjects(env, exports);
}
