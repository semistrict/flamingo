/** An HTML comment, an element whose content is text, or the opening tag of any other. */
const MARKUP =
  /<!--[\s\S]*?(?:-->|$)|(<(script|style|textarea|title|noscript|template)\b(?:[^"'>]|"[^"]*"|'[^']*')*>)([\s\S]*?<\/\2\s*>|[\s\S]*$)|<[a-z](?:[^"'>]|"[^"]*"|'[^']*')*>/gi;
/** Elements whose address is a place to go, which the page's own router understands, not a file to load. */
const NAVIGATION = /^<(?:a|area|base|form)\b/i;
const ATTRIBUTE = /([^\s"'<>/=]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'=<>`]+)/g;
/** From the page itself, as opposed to `https:…`, `/…`, `#…` and `?…`. */
const RELATIVE = /^(?![a-z][a-z0-9+.-]*:|[/#?]|$)/i;

/**
 * `/index.html` as it answers a nested route (`/tasks/42`) of a single-page app: what it loads by
 * relative address (`./assets/app.js`, as bundlers write for a site that may be served anywhere)
 * is at the site's root, `sandboxBase`, and not beside the route.
 */
export function loadFromSiteRoot(html: string, sandboxBase: string): string {
  return html.replace(MARKUP, (whole: string, textElement: string | undefined, _name, content: string | undefined) => {
    if (whole.startsWith("<!--") || NAVIGATION.test(whole)) return whole;
    return rewriteTag(textElement ?? whole, sandboxBase) + (content ?? "");
  });
}

function rewriteTag(tag: string, sandboxBase: string): string {
  return tag.replace(ATTRIBUTE, (attribute: string, name: string, equals: string, quoted: string) => {
    if (!/^(?:src|href|poster)$/i.test(name)) return attribute;
    const quote = /^["']/.test(quoted) ? quoted[0]! : "";
    const address = quote ? quoted.slice(1, -1) : quoted;
    return RELATIVE.test(address) ? `${name}${equals}${quote}${sandboxBase}/${address}${quote}` : attribute;
  });
}
