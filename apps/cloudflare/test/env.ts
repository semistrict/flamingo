import { env as bindings } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { withDurableObjects } from "../src/env.ts";

/** The Worker's `Env` as its handlers and Durable Objects see it (namespaces from `exports`). */
export const env = withDurableObjects(bindings, exports);
