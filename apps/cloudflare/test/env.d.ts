import type { Env as FlamingoEnv } from "../src/env.ts";

declare global {
  namespace Cloudflare {
    interface Env extends FlamingoEnv {}
  }
}
