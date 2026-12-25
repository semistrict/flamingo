/** What `<Markdown>` shows: a file of its own, loaded by the first page that has any. */
import { createElement, Fragment, useMemo, type CSSProperties, type ReactNode } from "react";
import { allowedAttributes, isAllowed } from "./allowed-html.ts";
import { Code } from "./code.tsx";
import { applyRules } from "./inline-rules.tsx";
import type { MarkdownComponents, MarkdownProps } from "./markdown.tsx";
import { parseMarkdown } from "./parse-markdown.ts";
import { safeImage, safeLink } from "./safe-address.ts";

interface Options extends Pick<MarkdownProps, "components" | "inline"> {
  /** Within a link, which cannot have another in it. */
  inLink?: boolean;
}

const HTML = "http://www.w3.org/1999/xhtml";
/** Between the parts of a table is only the white space that they were written with. */
const TABLE_PARTS = new Set(["table", "thead", "tbody", "tfoot", "tr"]);

export function MarkdownDocument({ text, breaks = false, ...options }: Options & { text: string; breaks?: boolean }) {
  const body = useMemo(() => parseMarkdown(text, breaks), [text, breaks]);
  return contentOf(body, options);
}

/** What is in an element. Its place in there is each node's key, as Markdown that changes grows at its end. */
function contentOf(parent: Element, options: Options): ReactNode {
  return [...parent.childNodes].map((node, index) => {
    if (node.nodeType === Node.TEXT_NODE) return <Fragment key={index}>{text((node as Text).data, parent, options)}</Fragment>;
    // Neither comments nor drawings (SVG) and formulas, which have elements and attributes of their own.
    if (node.nodeType !== Node.ELEMENT_NODE || (node as Element).namespaceURI !== HTML) return null;
    return <Fragment key={index}>{element(node as Element, options)}</Fragment>;
  });
}

function text(data: string, { localName: parent }: Element, { inline }: Options): ReactNode {
  if (TABLE_PARTS.has(parent) && !data.trim()) return null;
  return applyRules(data, inline);
}

function element(node: Element, options: Options): ReactNode {
  const { components, inLink } = options;
  const tag = node.localName;
  switch (tag) {
    case "a":
      return link(node, options);
    case "img":
      return image(node, options);
    case "input":
      return isTaskBox(node) ? <TaskBox done={node.hasAttribute("checked")} /> : null;
    case "pre":
      return isCodeBlock(node) ? <Block code={node.firstElementChild!} render={components?.code} /> : <pre>{contentOf(node, { components, inLink })}</pre>;
    case "code":
    case "kbd":
      return createElement(tag, null, contentOf(node, { components, inLink }));
    case "li":
      return <li className={isTask(node) ? "fl-prose-task" : undefined}>{contentOf(node, options)}</li>;
    case "th":
    case "td":
      return createElement(tag, { ...allowedAttributes(node), style: alignmentOf(node) }, contentOf(node, options));
    case "table":
      return <div className="fl-prose-table">{createElement(tag, allowedAttributes(node), contentOf(node, options))}</div>;
    case "br":
    case "hr":
      return createElement(tag);
    default:
      return isAllowed(tag) ? createElement(tag, allowedAttributes(node), contentOf(node, options)) : contentOf(node, options);
  }
}

function link(node: Element, { components }: Options): ReactNode {
  // Names in the text of a link are part of the link: no inline rules.
  const children = contentOf(node, { components, inLink: true });
  return linkTo(node.getAttribute("href"), node.getAttribute("title"), children, components);
}

function linkTo(address: string | null, title: string | null, children: ReactNode, components?: MarkdownComponents): ReactNode {
  const href = address === null ? null : safeLink(address);
  if (href === null) return children;
  const props = { href, title: title ?? undefined, children };
  return components?.a ? <Custom render={components.a} props={props} /> : <a {...props} />;
}

function image(node: Element, { components, inLink }: Options): ReactNode {
  const address = node.getAttribute("src") ?? "";
  const alt = node.getAttribute("alt") ?? "";
  const title = node.getAttribute("title");
  const src = safeImage(address);
  // One from elsewhere is a link, or, in a link, its description.
  if (src === null) return inLink ? alt || address : linkTo(address, title, alt || address, components);
  const props = { src, alt, title: title ?? undefined };
  return components?.img ? <Custom render={components.img} props={props} /> : <img {...allowedAttributes(node)} {...props} loading="lazy" />;
}

function Block({ code, render }: { code: Element; render: MarkdownComponents["code"] }) {
  const lang = /(?:^|\s)language-(\S+)/.exec(code.className)?.[1] ?? "";
  const text = code.textContent!.replace(/\n$/, "");
  return render ? <Custom render={render} props={{ lang, children: text }} /> : <Code lang={lang || undefined}>{text}</Code>;
}

function TaskBox({ done }: { done: boolean }) {
  return <input type="checkbox" checked={done} disabled readOnly aria-label={done ? "Done" : "Not done"} />;
}

const isTaskBox = (node: Element | null) => node?.localName === "input" && node.getAttribute("type") === "checkbox";

/** `- [x] this`, whose box is in a paragraph where the list's items are apart. */
function isTask({ firstElementChild: first }: Element): boolean {
  return isTaskBox(first?.localName === "p" ? first.firstElementChild : first);
}

const isCodeBlock = ({ childNodes: [only, more] }: Element) => !more && (only as Element | undefined)?.localName === "code";

function alignmentOf(cell: Element): CSSProperties | undefined {
  const align = cell.getAttribute("align")?.toLowerCase();
  return align === "left" || align === "center" || align === "right" ? { textAlign: align } : undefined;
}

/**
 * One of the page's own components. Calling it here, rather than making it an element's type, keeps
 * what it shows when the page writes `components={{ … }}` inline and so passes a new function each time.
 */
function Custom<P>({ render, props }: { render: (props: P) => ReactNode; props: P }) {
  return render(props);
}
