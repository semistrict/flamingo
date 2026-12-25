import { Children, isValidElement, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { Code } from "../rich/code.tsx";
import { Diagram } from "../rich/diagram.tsx";
import { plainText, slugOf } from "./plain-text.ts";

/** What to show in place of an element, or for a name that the document uses and does not import. */
export type MdxComponents = Readonly<Record<string, ComponentType<any> | string>>;

/** A heading has an address of its own: `[Rolling back](#rolling-back)`. */
function heading(Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
  return function Heading(props: ComponentProps<"h1">) {
    return <Tag id={slugOf(plainText(props.children)) || undefined} {...props} />;
  };
}

/** Part of a table, without the line breaks that Markdown leaves between its rows and cells: React allows no text there. */
function tablePart(Tag: "thead" | "tbody" | "tr") {
  return function TablePart({ children, ...props }: { children?: ReactNode }) {
    return <Tag {...props}>{withoutText(children)}</Tag>;
  };
}

const withoutText = (children: ReactNode) => Children.toArray(children).filter((child) => typeof child !== "string");

function Table({ children, ...props }: ComponentProps<"table">) {
  return (
    <div className="fl-prose-table">
      <table {...props}>{withoutText(children)}</table>
    </div>
  );
}

/** A fenced block: source code, or what `mermaid` says drawn. */
function Fence({ children, ...props }: ComponentProps<"pre">) {
  if (!isValidElement<ComponentProps<"code">>(children) || Children.count(children) !== 1) return <pre {...props}>{children}</pre>;
  const lang = /(?:^|\s)language-(\S+)/.exec(children.props.className ?? "")?.[1];
  const text = plainText(children.props.children).replace(/\n$/, "");
  return lang === "mermaid" ? <Diagram>{text}</Diagram> : <Code lang={lang}>{text}</Code>;
}

function ListItem({ className, ...props }: ComponentProps<"li">) {
  return <li {...props} className={className === "task-list-item" ? "fl-prose-task" : className} />;
}

const COMPONENTS: MdxComponents = {
  h1: heading("h1"),
  h2: heading("h2"),
  h3: heading("h3"),
  h4: heading("h4"),
  h5: heading("h5"),
  h6: heading("h6"),
  table: Table,
  thead: tablePart("thead"),
  tbody: tablePart("tbody"),
  tr: tablePart("tr"),
  pre: Fence,
  li: ListItem,
  img: (props: ComponentProps<"img">) => <img loading="lazy" {...props} />,
  wrapper: ({ children }: { children?: ReactNode }) => <div className="fl-prose">{children}</div>,
};

/** Called by every document the compiler has compiled. A document's `components` go before these. */
export function useMDXComponents(): MdxComponents {
  return COMPONENTS;
}
