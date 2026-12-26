import { normalizeSiteRoute, siteRouteAnswers } from "@flamingo/core";
import type { SiteAppDescriptor, SiteBuildSettings } from "@flamingo/protocol";

/** What answers a request for a site: the same for the Worker, from a manifest, and for the site's Durable Object. */

export type SiteServingSettings = Omit<SiteBuildSettings, "redirects"> & { redirects?: Record<string, string> };

export interface SiteFileEntry {
  /** Names the file's content: another content has another name. */
  contentId: string;
  contentType: string;
}

/** A version of a site: its files by route (`/assets/app.js`), and how it wants them served. */
export interface ServedFiles<F extends SiteFileEntry = SiteFileEntry> {
  files: ReadonlyMap<string, F>;
  settings: SiteServingSettings;
}

export type SiteAnswer<F extends SiteFileEntry = SiteFileEntry> =
  | { kind: "redirect"; from: string; to: string }
  | { kind: "file"; route: string; file: F }
  /** The page of an app, which has no file. */
  | { kind: "app"; app: SiteAppDescriptor };

/** `null` when the site has nothing at `rawRoute`. */
export function answerSiteRoute<F extends SiteFileEntry>(
  { files, settings: { app, spa, redirects } }: ServedFiles<F>,
  rawRoute: string,
): SiteAnswer<F> | null {
  const requested = normalizeSiteRoute(rawRoute);
  if (!requested) return null;
  const to = redirects?.[requested];
  if (to) return { kind: "redirect", from: requested, to };
  const answers = siteRouteAnswers(requested, { app: app !== undefined, spa });
  for (const route of answers.files) {
    const file = files.get(route);
    if (file) return { kind: "file", route, file };
  }
  return answers.app && app ? { kind: "app", app } : null;
}
