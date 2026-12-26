import { fromBase64Url, toBase64Url } from "@flamingo/core";
import type { StoredObjectRef } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import type { ServedFiles, SiteFileEntry, SiteServingSettings } from "./answer.ts";

/**
 * A manifest says everything it takes to serve one version of a site: its files, and where each is
 * in object storage. A version never changes, so neither does its manifest, and the Worker serves
 * the site from it without asking the site's Durable Object.
 *
 * Manifests are kept in Workers KV, which has them near every visitor. They hold the keys of the
 * objects they name, so they are sealed there. KV is optional and may forget: the Durable Object
 * makes a version's manifest again as long as it has the version.
 */

/** Names a version of a site: a build, or a commit whose files are served as they are. */
export interface SiteVersion {
  kind: "build" | "commit" | "unmoved-deploy";
  /** Of the build, or of the commit. */
  id: string;
}

export interface SiteAddress {
  orgId: string;
  databaseId: string;
}

export interface SiteManifestFile extends SiteFileEntry {
  object: StoredObjectRef;
}

export type SiteManifest = ServedFiles<SiteManifestFile>;

/** Change it with the stored form, or with what goes into a manifest (such as content types). */
const FORMAT = 1;
/** Bounds what deleted sites and old versions leave behind. */
const KEPT_SECONDS = 365 * 24 * 60 * 60;
/** How long a location may go without asking KV's central stores again. */
const LOCAL_CACHE_SECONDS = 24 * 60 * 60;

type ManifestEnv = Pick<Env, "SITE_MANIFESTS" | "SESSION_SECRET">;

/** `[route, contentId, contentType, objectKey, keyId, key]` */
type StoredFile = [string, string, string, string, string | null, string | null];
interface StoredManifest {
  settings: SiteServingSettings;
  files: StoredFile[];
}

/** Names a version among those of every site. */
export function siteVersionKey({ orgId, databaseId }: SiteAddress, { kind, id }: SiteVersion): string {
  return `site-manifest/${FORMAT}/${orgId}/${databaseId}/${kind}/${id}`;
}

/** `null` when KV does not have it. */
export async function readStoredManifest(
  env: ManifestEnv,
  site: SiteAddress,
  version: SiteVersion,
): Promise<SiteManifest | null> {
  const key = siteVersionKey(site, version);
  const sealed = await env.SITE_MANIFESTS?.get(key, { cacheTtl: LOCAL_CACHE_SECONDS });
  const stored = sealed ? await unsealJson<StoredManifest>(env, "site-manifest", sealed) : null;
  return stored && fromStored(stored);
}

export async function writeStoredManifest(
  env: ManifestEnv,
  site: SiteAddress,
  version: SiteVersion,
  manifest: SiteManifest,
): Promise<void> {
  if (!env.SITE_MANIFESTS) return;
  const sealed = await sealJson(env, "site-manifest", toStored(manifest));
  await env.SITE_MANIFESTS.put(siteVersionKey(site, version), sealed, { expirationTtl: KEPT_SECONDS });
}

function toStored({ settings, files }: SiteManifest): StoredManifest {
  return {
    settings,
    files: Array.from(files, ([route, { contentId, contentType, object: { objectKey, encryption } }]) => [
      route,
      contentId,
      contentType,
      objectKey,
      encryption?.keyId ?? null,
      encryption ? toBase64Url(encryption.key) : null,
    ]),
  };
}

function fromStored({ settings, files }: StoredManifest): SiteManifest {
  return {
    settings,
    files: new Map(
      files.map(([route, contentId, contentType, objectKey, keyId, key]) => [
        route,
        {
          contentId,
          contentType,
          object: { objectKey, encryption: keyId !== null && key !== null ? { keyId, key: fromBase64Url(key) } : null },
        },
      ]),
    ),
  };
}
