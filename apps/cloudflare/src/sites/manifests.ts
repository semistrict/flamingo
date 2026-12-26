import type { Env } from "../env.ts";
import { InFlight } from "../in-flight.ts";
import {
  readStoredManifest,
  siteVersionKey,
  type SiteAddress,
  type SiteManifest,
  type SiteVersion,
} from "../site-files/manifest.ts";
import { databaseStub } from "./pages/shared.ts";

/** Files of all the manifests an isolate keeps: some 10 MB. */
const MAX_KEPT_FILES = 40_000;

/** The least recently used first. */
const kept = new Map<string, SiteManifest>();
const loading = new InFlight<SiteManifest | null>();

/**
 * The manifest of a version of a site, from the nearest place that has it: this isolate, KV, or the
 * site's Durable Object, which puts it in KV. `null` when the site does not have the version.
 */
export async function loadSiteManifest(
  env: Env,
  site: SiteAddress,
  version: SiteVersion,
): Promise<SiteManifest | null> {
  const key = siteVersionKey(site, version);
  const known = kept.get(key) ?? (await loading.run(key, () => fetchManifest(env, site, version)));
  if (known) keep(key, known);
  return known;
}

async function fetchManifest(env: Env, site: SiteAddress, version: SiteVersion): Promise<SiteManifest | null> {
  const stored = await readStoredManifest(env, site, version).catch((err: unknown) => {
    console.error("Reading a site's manifest from KV failed:", err);
    return null;
  });
  return stored ?? ((await databaseStub(env, site.orgId, site.databaseId).siteManifest(version)) as SiteManifest | null);
}

function keep(key: string, manifest: SiteManifest): void {
  kept.delete(key);
  kept.set(key, manifest);
  let files = 0;
  for (const { files: { size } } of kept.values()) files += size;
  for (const [oldest, { files: { size } }] of kept) {
    if (files <= MAX_KEPT_FILES || oldest === key) break;
    kept.delete(oldest);
    files -= size;
  }
}
