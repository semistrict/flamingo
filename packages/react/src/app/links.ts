import type { FlamingoSite, SiteLocation } from "@flamingo/client";

const HERE = "http://site.invalid";
/** `report.pdf`, but not `v1.2`. */
const FILE = /\.[a-z][a-z0-9]*$/i;

/** Where a click takes the app without loading a document, or null for a click that is not the app's. */
export function routeOfClick(event: MouseEvent, location: SiteLocation): URL | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!link || link.hasAttribute("download") || !["", "_self"].includes(link.getAttribute("target") ?? "")) return null;
  const url = URL.parse(link.getAttribute("href") ?? "", `${HERE}${location.href}`);
  if (url?.origin !== HERE || FILE.test(url.pathname)) return null;
  // Within the page: the browser scrolls there.
  if (url.hash && url.pathname === location.path && url.search === location.search) return null;
  return url;
}

/**
 * Make plain links (`<a href="/tasks/42">`) move within the app. The page's own handlers come first:
 * React's sit below `document`, and a click they prevented is left alone.
 */
export function followLinks(site: FlamingoSite): () => void {
  const onClick = (event: MouseEvent) => {
    const url = routeOfClick(event, site.location);
    if (!url) return;
    event.preventDefault();
    const href = `${url.pathname}${url.search}${url.hash}`;
    site.navigate(href, { replace: href === site.location.href });
    // As a document would load: at its top, or at the element the link names. Once React has shown it.
    requestAnimationFrame(() => {
      if (url.hash) document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView();
      else window.scrollTo(0, 0);
    });
  };
  document.addEventListener("click", onClick);
  return () => document.removeEventListener("click", onClick);
}
