import type { Env } from "../env.ts";
import { sealStableJson, unsealJson } from "../sealed.ts";
import type { SiteAddress, SiteVersion } from "../site-files/manifest.ts";

/**
 * Sandboxed pages have an opaque origin, so their requests for their own files (scripts, styles,
 * images) carry no cookies. The shell, which has checked who the viewer is, puts a sealed token in
 * the sandbox URL instead (`/sandbox/<token>/...`).
 *
 * The token opens the files of one version of one site and nothing else, to whoever has the URL,
 * and for as long as the version is kept: nobody can guess it, and whoever has it was once shown
 * those files. It grants nothing of the site's data, which the page gets through its shell. So
 * files need no check of the viewer, and hence no Durable Object, and as the same page always has
 * the same token, browsers and Cloudflare can keep them.
 */
export interface SandboxPageGrant extends SiteAddress {
  /** `null` in the emulator, for files served from the project's directory. */
  version: SiteVersion | null;
  /** The site's name: an app's title until it sets one. */
  siteName: string;
  /** The version of the organization's theme that pages get. */
  themeVersion: number;
  hideChrome?: boolean;
  /** Minted for a page shown inside another app. */
  embed?: boolean;
  /** Shell's public site base path (e.g. `/s/<org>/<app>`, `/<app>`, or `/sites/<org>/<db>`). */
  siteBase?: string;
}

const FORMAT = 2;

export function mintSandboxToken(env: Env, grant: SandboxPageGrant): Promise<string> {
  // Always in this order, for the same grant to have the same token.
  return sealStableJson(env, "sandbox-token", {
    v: FORMAT,
    orgId: grant.orgId,
    databaseId: grant.databaseId,
    version: grant.version && { kind: grant.version.kind, id: grant.version.id },
    siteName: grant.siteName,
    themeVersion: grant.themeVersion,
    ...(grant.hideChrome ? { hideChrome: true } : {}),
    ...(grant.embed ? { embed: true } : {}),
    ...(grant.siteBase ? { siteBase: grant.siteBase } : {}),
  } satisfies SandboxPageGrant & { v: number });
}

/** `null` for anything Flamingo did not mint, or minted before tokens were like this. */
export async function readSandboxToken(env: Env, token: string): Promise<SandboxPageGrant | null> {
  const payload = await unsealJson<SandboxPageGrant & { v: number }>(env, "sandbox-token", token);
  if (payload?.v !== FORMAT) return null;
  const { v: _, ...grant } = payload;
  return grant;
}
