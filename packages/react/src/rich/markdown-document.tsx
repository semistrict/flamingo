/** What `<Markdown>` shows: a file of its own, loaded by the first page that has any. */
import { lexer, type MarkedToken, type Token, type Tokens } from "marked";
import { createElement, Fragment, useMemo, type ReactNode } from "react";
import { Code } from "./code.tsx";
import { decodeEntities } from "./entities.ts";
import { applyRules } from "./inline-rules.tsx";
import type { MarkdownComponents, MarkdownProps } from "./markdown.tsx";
import { safeImage, safeLink } from "./safe-address.ts";

type Options = Pick<MarkdownProps, "components" | "inline">;

export function MarkdownDocument({ text, breaks = false, ...options }: Options & { text: string; breaks?: boolean }) {
  const tokens = useMemo(() => lexer(text, { gfm: true, breaks }), [text, breaks]);
  return show(tokens, options);
}

function show(tokens: readonly Token[] | undefined, options: Options): ReactNode {
  return tokens?.map((token, index) => <Fragment key={index}>{element(token as MarkedToken, options)}</Fragment>);
}

function element(token: MarkedToken, options: Options): ReactNode {
  const { components, inline } = options;
  switch (token.type) {
    case "paragraph":
      return <p>{show(token.tokens, options)}</p>;
    case "heading":
      return createElement(`h${token.depth}`, null, show(token.tokens, options));
    case "list":
      return list(token, options);
    case "blockquote":
      return <blockquote>{show(token.tokens, options)}</blockquote>;
    case "code":
      return <Block text={token.text} lang={token.lang?.split(/\s/)[0] ?? ""} render={components?.code} />;
    case "table":
      return table(token, options);
    case "hr":
      return <hr />;
    case "text":
      // The text of a list item holds what is in it. Between raw HTML tags, nothing stands for anything else.
      if (token.tokens) return show(token.tokens, options);
      return applyRules(token.escaped ? token.text : decodeEntities(token.text), inline);
    case "strong":
      return <strong>{show(token.tokens, options)}</strong>;
    case "em":
      return <em>{show(token.tokens, options)}</em>;
    case "del":
      return <del>{show(token.tokens, options)}</del>;
    case "codespan":
      return <code>{token.text}</code>;
    case "br":
      return <br />;
    case "checkbox":
      return <input type="checkbox" checked={token.checked} disabled readOnly aria-label={token.checked ? "Done" : "Not done"} />;
    case "link":
      return link(token.href, token.title, show(token.tokens, { components }), components);
    case "image":
      return image(token, components);
    case "html":
    case "escape":
      return token.text;
    case "space":
    case "def":
      return null;
    default:
      return token.raw;
  }
}

function list({ ordered, start, items }: Tokens.List, options: Options): ReactNode {
  const children = items.map((item, index) => (
    <li key={index} className={item.task ? "fl-prose-task" : undefined}>
      {show(item.tokens, options)}
    </li>
  ));
  return ordered ? <ol start={start || undefined}>{children}</ol> : <ul>{children}</ul>;
}

function table({ header, rows }: Tokens.Table, options: Options): ReactNode {
  const cells = (row: readonly Tokens.TableCell[], tag: "th" | "td") =>
    row.map((cell, index) => createElement(tag, { key: index, style: { textAlign: cell.align ?? undefined } }, show(cell.tokens, options)));
  return (
    <div className="fl-prose-table">
      <table>
        <thead>
          <tr>{cells(header, "th")}</tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>{cells(row, "td")}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function link(address: string, title: string | null | undefined, children: ReactNode, components?: MarkdownComponents): ReactNode {
  const href = safeLink(decodeEntities(address));
  if (href === null) return children;
  const props = { href, title: title ? decodeEntities(title) : undefined, children };
  return components?.a ? <Custom render={components.a} props={props} /> : <a {...props} />;
}

function image({ href, title, text }: Tokens.Image, components?: MarkdownComponents): ReactNode {
  const address = decodeEntities(href);
  const alt = decodeEntities(text);
  const src = safeImage(address);
  if (src === null) return link(href, title, alt || address, components);
  const props = { src, alt, title: title ? decodeEntities(title) : undefined };
  return components?.img ? <Custom render={components.img} props={props} /> : <img {...props} loading="lazy" />;
}

function Block({ text, lang, render }: { text: string; lang: string; render: MarkdownComponents["code"] }) {
  return render ? <Custom render={render} props={{ lang, children: text }} /> : <Code lang={lang || undefined}>{text}</Code>;
}

/**
 * One of the page's own components. Calling it here, rather than making it an element's type, keeps
 * what it shows when the page writes `components={{ … }}` inline and so passes a new function each time.
 */
function Custom<P>({ render, props }: { render: (props: P) => ReactNode; props: P }) {
  return render(props);
}
