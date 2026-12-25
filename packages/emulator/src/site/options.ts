import { normalizeSiteRoute } from "@flamingo/core";
import type { SiteThemeMode } from "@flamingo/protocol";
import { readManifestObject } from "../project/manifest.ts";

/** What `site` in `flamingo.jsonc` says about serving the site. */
export interface LocalSiteOptions {
  /** The site is what `site.build` writes, so none of it is compiled here. */
  build: boolean;
  spa: boolean;
  hideChrome: boolean;
  comments: boolean;
  presence: boolean;
  theme?: SiteThemeMode;
  ignore: string[];
  redirects?: Record<string, string>;
}

function parseRedirects(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const from = typeof (item as { from?: unknown }).from === "string" ? normalizeSiteRoute((item as { from: string }).from) : null;
      const to = typeof (item as { to?: unknown }).to === "string" ? normalizeSiteRoute((item as { to: string }).to) : null;
      if (from && to && from !== to) out[from] = to;
    }
  } else {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== "string") continue;
      const from = normalizeSiteRoute(k);
      const to = normalizeSiteRoute(v);
      if (from && to && from !== to) out[from] = to;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function readLocalSiteOptions(projectDir: string | undefined): Promise<LocalSiteOptions> {
  const defaults: LocalSiteOptions = { build: false, spa: true, hideChrome: false, comments: true, presence: true, ignore: [] };
  if (!projectDir) return defaults;
  const manifest = await readManifestObject(projectDir);
  if (!manifest) return defaults;
  const siteCfg =
    manifest.obj.site && typeof manifest.obj.site === "object" && !Array.isArray(manifest.obj.site)
      ? (manifest.obj.site as Record<string, unknown>)
      : null;
  if (!siteCfg) return defaults;
  return {
    build: Boolean(siteCfg.build),
    spa: siteCfg.spa !== false,
    hideChrome: siteCfg.hideChrome === true,
    comments: siteCfg.comments !== false,
    presence: siteCfg.presence !== false,
    theme:
      siteCfg.theme === "none" || siteCfg.theme === "flamingo" || siteCfg.theme === "inherit"
        ? siteCfg.theme
        : undefined,
    ignore: Array.isArray(siteCfg.ignore)
      ? siteCfg.ignore.filter((v): v is string => typeof v === "string")
      : [],
    redirects: parseRedirects(siteCfg.redirects),
  };
}
