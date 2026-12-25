/**
 * The HTML that others may write in Markdown: what gives text its form. Any other element shows as
 * what is in it, and any other attribute is left out. Links and images are not here, as their addresses
 * need a look first, nor are `class`, `style` and `id`, which could pass for a part of the page.
 */
const ELEMENTS = new Set(
  (
    "h1 h2 h3 h4 h5 h6 p div span br hr blockquote pre ul ol li dl dt dd table caption thead tbody tfoot tr th td " +
    "details summary figure figcaption strong b em i u s del ins sub sup small mark code kbd samp var q cite abbr dfn time ruby rt rp"
  ).split(" "),
);

type Attributes = Record<string, string | number | true>;
/** The attribute's name in React, and which values it may have. */
type Rule = readonly [name: string, allowed: RegExp];

const SIZE = /^\d{1,4}%?$/;
const COUNT = /^\d{1,3}$/;
const ANY = /^/;
const ALIGN: Rule = ["align", /^(left|right|center|justify)$/i];

const EVERYWHERE: Record<string, Rule> = { title: ["title", ANY], dir: ["dir", /^(ltr|rtl|auto)$/i] };
const ALIGNED: Record<string, Rule> = { align: ALIGN };
const CELL: Record<string, Rule> = { colspan: ["colSpan", COUNT], rowspan: ["rowSpan", COUNT] };

const ATTRIBUTES: Record<string, Record<string, Rule>> = {
  ...Object.fromEntries(["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "table"].map((tag) => [tag, ALIGNED])),
  th: CELL,
  td: CELL,
  img: { align: ALIGN, width: ["width", SIZE], height: ["height", SIZE] },
  ol: { start: ["start", /^-?\d{1,9}$/] },
  time: { datetime: ["dateTime", ANY] },
};

/** Whether an element shows as itself. */
export const isAllowed = (tag: string): boolean => ELEMENTS.has(tag);

/** Its attributes that stay, for React. */
export function allowedAttributes(element: Element): Attributes {
  const tag = element.localName;
  const attributes: Attributes = {};
  for (const [name, [property, allowed]] of Object.entries({ ...EVERYWHERE, ...ATTRIBUTES[tag] })) {
    const value = element.getAttribute(name);
    if (value !== null && allowed.test(value)) attributes[property] = value;
  }
  if (tag === "details" && element.hasAttribute("open")) attributes.open = true;
  return attributes;
}
