import type { ComponentProps, ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { lazyModule } from "./lazy-module.ts";
import { textOf } from "./text-of.ts";

export interface MarkdownComponents {
  /** A fenced block. `lang` is the word after the fence, or "". */
  code?(props: { lang: string; children: string }): ReactNode;
  a?(props: { href: string; title?: string; children: ReactNode }): ReactNode;
  img?(props: { src: string; alt: string; title?: string }): ReactNode;
}

export interface InlineRule {
  /** What to look for in the text, never in code or links: `/@(\w+)/`. */
  match: RegExp;
  render(match: RegExpExecArray): ReactNode;
}

export interface MarkdownProps extends Omit<ComponentProps<"div">, "children"> {
  /** What to show in place of the usual elements. */
  components?: MarkdownComponents;
  /** Names, channels and the like, as elements of your own. */
  inline?: readonly InlineRule[];
  /** Each new line is one on the page too, as people expect of a chat message. */
  breaks?: boolean;
  /** The Markdown, as one string: `<Markdown>{comment.body}</Markdown>`. */
  children?: ReactNode;
}

const useDocument = lazyModule(() => import("./markdown-document.tsx"));

/**
 * Markdown, as elements. Safe for what others wrote: of the HTML in it only what gives text its form
 * stays (`<details>`, `<kbd>`, `<p align="center">`), links go only to web and mail addresses, and
 * images from elsewhere become links.
 */
export function Markdown({ components, inline, breaks, className, children, ...props }: MarkdownProps) {
  const text = textOf("Markdown", children);
  const module = useDocument();
  return (
    <div {...props} className={classNames("fl-prose", className)}>
      {module ? (
        <module.MarkdownDocument text={text} components={components} inline={inline} breaks={breaks} />
      ) : (
        <div className="fl-prose-plain">{text}</div>
      )}
    </div>
  );
}
