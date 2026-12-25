import { useMemo, type ComponentProps, type ReactNode } from "react";
import { classNames } from "../class-names.ts";
import { dedent, parseLineRanges } from "./code-source.ts";
import { CopyButton } from "./copy-button.tsx";
import { lazyModule } from "./lazy-module.ts";
import { textOf } from "./text-of.ts";

export interface CodeProps extends Omit<ComponentProps<"div">, "children" | "lang"> {
  /** `ts`, `jsx`, `json`, `bash`, `rules` and so on. Without one, that of the file's name. */
  lang?: string;
  /** The file's name, shown above. */
  file?: string;
  /** Lines to mark, counted from 1: `"2,4-6"`. */
  mark?: string;
  /** The source, as one string: `<Code lang="ts">{source}</Code>`. */
  children?: ReactNode;
}

const useHighlighter = lazyModule(() => import("./highlight.ts"));

/** Coloring takes time with the length, and nobody reads a text this long for its colors. */
const MAX_COLORED = 200_000;

/** Source code in the theme's colors, with a button that copies it. */
export function Code({ lang, file, mark, className, children, ...props }: CodeProps) {
  const text = textOf("Code", children);
  const source = useMemo(() => dedent(text), [text]);
  const language = lang ?? file?.split(".").slice(1).pop() ?? "";
  const highlighter = useHighlighter(language !== "");
  const html = useMemo(
    () => (language && source.length <= MAX_COLORED ? (highlighter?.highlightCode(source, language) ?? null) : null),
    [highlighter, source, language],
  );
  const marked = mark ? parseLineRanges(mark, source.split("\n").length) : [];
  return (
    <div {...props} className={classNames("fl-code", className)}>
      {file ? <div className="fl-code-file">{file}</div> : null}
      <div className="fl-code-scroll" tabIndex={0} role="group" aria-label={file ?? "Code"}>
        <div className="fl-code-sheet">
          {marked.map((line) => (
            <div key={line} className="fl-code-mark" style={{ top: `calc(${line - 1} * 1lh)` }} />
          ))}
          <pre translate="no">{html === null ? <code>{source}</code> : <code dangerouslySetInnerHTML={{ __html: html }} />}</pre>
        </div>
      </div>
      <CopyButton text={source} />
    </div>
  );
}
