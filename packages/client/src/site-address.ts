import { sandboxBaseOf, type SiteLocation, type SiteNavigateOptions } from "@flamingo/protocol";

/** Where in the site the page is, and going elsewhere: `site.location` and `site.navigate()`, without a connection. */
export interface SiteAddress {
  getLocation(): SiteLocation;
  navigate(to: string, options?: SiteNavigateOptions): void;
  back(): void;
  forward(): void;
  go(delta: number): void;
  subscribe(listener: (location: SiteLocation) => void): () => void;
}

const BRIDGE_KEY = Symbol.for("flamingo.siteHistory");

/** The page's own part of the shell's history, which its head bootstrap (`sandbox-bootstrap.ts`) puts there. */
function bridge(): SiteAddress | null {
  const candidate = (globalThis as Record<symbol, unknown>)[BRIDGE_KEY];
  if (!candidate || typeof candidate !== "object") return null;
  const { getLocation, navigate, back, forward, go, subscribe } = candidate as Partial<SiteAddress>;
  return [getLocation, navigate, back, forward, go, subscribe].every((method) => typeof method === "function") ? (candidate as SiteAddress) : null;
}

/** The page, from its head bootstrap on, or the browser's own address outside a Flamingo shell. */
export function siteAddress(): SiteAddress {
  return bridge() ?? BROWSER;
}

const browser = globalThis as {
  location?: Location;
  history?: History;
  addEventListener?: typeof addEventListener;
  removeEventListener?: typeof removeEventListener;
};
const listeners = new Set<(location: SiteLocation) => void>();

/** Outside a Flamingo shell. */
const BROWSER: SiteAddress = {
  getLocation() {
    const { pathname = "/", search = "", hash = "" } = browser.location ?? {};
    const base = sandboxBaseOf(pathname);
    const path = (base ? pathname.slice(base.length) : pathname) || "/";
    return { path, search, hash, params: new URLSearchParams(search), href: `${path}${search}${hash}`, state: browser.history?.state ?? null };
  },
  navigate(to, { replace = false, reload = false, state = null } = {}) {
    if (reload) return replace ? browser.location?.replace(to) : browser.location?.assign(to);
    if (replace) browser.history?.replaceState(state, "", to);
    else browser.history?.pushState(state, "", to);
    const location = BROWSER.getLocation();
    for (const listener of [...listeners]) {
      try {
        listener(location);
      } catch (error) {
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
  },
  back: () => browser.history?.back(),
  forward: () => browser.history?.forward(),
  go: (delta) => browser.history?.go(delta),
  subscribe(listener) {
    const onChange = () => listener(BROWSER.getLocation());
    listeners.add(listener);
    browser.addEventListener?.("popstate", onChange);
    browser.addEventListener?.("hashchange", onChange);
    return () => {
      listeners.delete(listener);
      browser.removeEventListener?.("popstate", onChange);
      browser.removeEventListener?.("hashchange", onChange);
    };
  },
};
