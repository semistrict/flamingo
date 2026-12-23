import type { ServerFeature } from "@flamingo/commands";
import type { Env } from "./env.ts";

/** What this deployment can do beyond what every one can, by the bindings it was given. */
export function serverFeatures(env: Env): ReadonlySet<ServerFeature> {
  const features = new Set<ServerFeature>();
  if (env.LOADER) features.add("code");
  if (env.BROWSER || env.BROWSER_CDP || env.BROWSER_CDP_URL?.trim()) features.add("browser");
  return features;
}
