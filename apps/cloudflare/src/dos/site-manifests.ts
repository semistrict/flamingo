import type { StoredObjectRef } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { InFlight } from "../in-flight.ts";
import {
  siteVersionKey,
  writeStoredManifest,
  type SiteAddress,
  type SiteManifest,
  type SiteManifestFile,
  type SiteVersion,
} from "../site-files/manifest.ts";
import type { SiteIndex } from "./site-serving.ts";

/** Contents looked up at a time, each of which may have to be put into object storage first. */
const CONCURRENT_CONTENTS = 6;

export interface SiteManifestsDeps {
  env: Pick<Env, "SITE_MANIFESTS" | "SESSION_SECRET">;
  /** The files of a version; `null` when the site does not have it (any more). */
  loadIndex(version: SiteVersion): Promise<SiteIndex | null>;
}

/** Makes the manifests the Worker serves the site's versions from, and hands them out through KV. */
export class SiteManifests {
  readonly #deps: SiteManifestsDeps;
  readonly #making = new InFlight<SiteManifest | null>();
  #last: { key: string; manifest: SiteManifest } | null = null;

  constructor(deps: SiteManifestsDeps) {
    this.#deps = deps;
  }

  /** The version's manifest, which is in KV from then on; `null` when the site does not have the version. */
  async publish(site: SiteAddress, version: SiteVersion): Promise<SiteManifest | null> {
    const key = siteVersionKey(site, version);
    if (this.#last?.key === key) return this.#last.manifest;
    return this.#making.run(key, async () => {
      const index = await this.#deps.loadIndex(version);
      if (!index) return null;
      const manifest = { settings: index.settings, files: await locateFiles(index) };
      this.#last = { key, manifest };
      await writeStoredManifest(this.#deps.env, site, version, manifest).catch((err: unknown) => {
        // The Worker asks here instead.
        console.error(`Storing the manifest '${key}' failed:`, err);
      });
      return manifest;
    });
  }
}

/** The index's files with the objects that hold them. One whose content is gone is left out. */
async function locateFiles(index: SiteIndex): Promise<Map<string, SiteManifestFile>> {
  const contentIds = [...new Set(Array.from(index.files.values(), ({ contentId }) => contentId))];
  const objects = new Map<string, StoredObjectRef>();
  const locateNext = async (): Promise<void> => {
    for (let contentId = contentIds.pop(); contentId !== undefined; contentId = contentIds.pop()) {
      const object = await index.object(contentId);
      if (object) objects.set(contentId, object);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENT_CONTENTS }, locateNext));

  const files = new Map<string, SiteManifestFile>();
  for (const [route, file] of index.files) {
    const object = objects.get(file.contentId);
    if (object) files.set(route, { ...file, object });
  }
  return files;
}
