const LINKED = new Set(["http:", "https:", "mailto:"]);

/** `address` as others wrote it, if a link may go there. Relative ones stay in the site. */
export function safeLink(address: string): string | null {
  const url = parse(address);
  return url && LINKED.has(url.protocol) ? address : null;
}

/** `address`, if the page may show the image: only the site's own. */
export function safeImage(address: string): string | null {
  const url = parse(address);
  const own = url && /^https?:$/.test(url.protocol) && url.origin === new URL(document.baseURI).origin;
  return own ? address : null;
}

/** The browser's own parser decides what the scheme is: it skips the tabs and controls that hide one. */
function parse(address: string): URL | null {
  return URL.parse(address, document.baseURI);
}
