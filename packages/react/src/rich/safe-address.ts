const LINKED = new Set(["http:", "https:", "mailto:", "tel:"]);

/** `address` as others wrote it, if a link may go there. Relative ones stay in the site. */
export function safeLink(address: string): string | null {
  const url = parse(address);
  return url && LINKED.has(url.protocol) ? address : null;
}

/** `address`, if the page may show the image: one of the site's own, or in the address itself. */
export function safeImage(address: string): string | null {
  const url = parse(address);
  if (!url) return null;
  const own = url.origin === new URL(document.baseURI).origin && url.origin !== "null";
  return own || /^data:image\//i.test(url.href) ? address : null;
}

/** The browser's own parser decides what the scheme is: it skips the tabs and controls that hide one. */
function parse(address: string): URL | null {
  return URL.parse(address, document.baseURI);
}
