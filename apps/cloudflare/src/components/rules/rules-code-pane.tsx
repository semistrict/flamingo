import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { RulesetAst } from "@flamingo/protocol";
import { tokenizeRulesByLine } from "@flamingo/core";
import { CopyButton } from "@/components/copy-button";
import { cn } from "@/lib/utils";
import {
  INDENT,
  LINE_HEIGHT_PX,
  offsetOf,
  TOKEN_CLASS,
  type RevealRequest,
} from "./rules-helpers";

export interface SegmentedToggleProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string; icon: ReactNode }>;
}

export function SegmentedToggle<T extends string>({
  value,
  onChange,
  options,
}: SegmentedToggleProps<T>) {
  return (
    <div className="inline-flex rounded-md border border-border bg-background/70 p-0.5">
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          aria-pressed={opt.value === value}
          onClick={() => onChange(opt.value)}
          className={cn(
            "inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium transition-colors",
            opt.value === value
              ? "bg-primary/15 text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {opt.icon}
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export interface CodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  errorLines: ReadonlySet<number>;
  reveal: RevealRequest | null;
  className?: string;
}

/** Syntax-highlighted monospace editor with a line-number gutter, Tab indentation, and line reveal. */
export function CodeEditor({ value, onChange, errorLines, reveal, className }: CodeEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterInnerRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const pendingCaret = useRef<number | null>(null);
  const [revealedLine, setRevealedLine] = useState<number | null>(null);

  const highlightedLines = useMemo(() => tokenizeRulesByLine(value), [value]);

  function syncScroll(el: HTMLTextAreaElement) {
    if (gutterInnerRef.current) {
      gutterInnerRef.current.style.transform = `translate3d(0, ${-el.scrollTop}px, 0)`;
    }
    if (highlightRef.current) {
      highlightRef.current.style.transform = `translate3d(${-el.scrollLeft}px, ${-el.scrollTop}px, 0)`;
    }
  }

  // Restore the caret after a programmatic edit and keep layers aligned when text length changes.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (pendingCaret.current !== null) {
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
    syncScroll(el);
  }, [value]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!reveal || !el) return;
    const offset = offsetOf(el.value, reveal.line, reveal.column);
    el.focus();
    el.setSelectionRange(offset, offset);
    el.scrollTop = Math.max(0, (reveal.line - 1) * LINE_HEIGHT_PX - el.clientHeight / 3);
    syncScroll(el);
    setRevealedLine(reveal.line);
  }, [reveal]);

  function edit(next: string) {
    setRevealedLine(null);
    onChange(next);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== "Tab" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const { selectionStart, selectionEnd } = e.currentTarget;
    pendingCaret.current = selectionStart + INDENT.length;
    edit(value.slice(0, selectionStart) + INDENT + value.slice(selectionEnd));
  }

  return (
    <div
      className={cn(
        "flex h-[20rem] overflow-hidden rounded-lg border border-input bg-background/85 font-mono text-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/40 sm:h-[30rem]",
        className,
      )}
      style={{ lineHeight: `${LINE_HEIGHT_PX}px` }}
    >
      <div
        aria-hidden
        className="shrink-0 overflow-hidden border-r border-border bg-muted/40 text-right text-muted-foreground select-none"
      >
        <div ref={gutterInnerRef} className="pt-2 pb-8 will-change-transform">
          {highlightedLines.map((_, idx) => {
            const line = idx + 1;
            return (
              <div
                key={line}
                className={cn(
                  "min-w-10 px-2 tabular-nums",
                  errorLines.has(line) && "bg-destructive/15 text-destructive",
                  line === revealedLine && "bg-primary/20 text-foreground",
                )}
              >
                {line}
              </div>
            );
          })}
        </div>
      </div>
      <div className="relative min-w-0 flex-1 overflow-hidden">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-hidden select-none"
        >
          <pre
            ref={highlightRef}
            className="m-0 w-max min-w-full py-2 font-mono text-xs tracking-normal whitespace-pre will-change-transform [font-variant-ligatures:none] [tab-size:2]"
            style={{ lineHeight: `${LINE_HEIGHT_PX}px` }}
          >
            {highlightedLines.map((tokens, idx) => {
              const line = idx + 1;
              return (
                <div
                  key={line}
                  style={{ height: `${LINE_HEIGHT_PX}px` }}
                  className={cn(
                    "px-3",
                    errorLines.has(line) && "bg-destructive/10",
                    line === revealedLine && "bg-primary/15",
                  )}
                >
                  {tokens.length === 0
                    ? "\u200b"
                    : tokens.map((token, ti) =>
                        token.kind === "plain" ? (
                          <span key={ti} className="text-foreground">
                            {token.text}
                          </span>
                        ) : (
                          <span key={ti} className={TOKEN_CLASS[token.kind]}>
                            {token.text}
                          </span>
                        ),
                      )}
                </div>
              );
            })}
          </pre>
        </div>
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={handleKeyDown}
          onScroll={(e) => syncScroll(e.currentTarget)}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          wrap="off"
          aria-label="Security rules source"
          style={{ lineHeight: `${LINE_HEIGHT_PX}px` }}
          className="relative z-10 block h-full w-full resize-none overflow-auto bg-transparent px-3 py-2 font-mono text-xs tracking-normal whitespace-pre text-transparent caret-foreground outline-none [font-variant-ligatures:none] [tab-size:2] selection:bg-primary/30 selection:text-transparent"
        />
      </div>
    </div>
  );
}

const JSON_TOKEN_RE =
  /("(?:\\u[0-9a-fA-F]{4}|\\[^u]|[^\\"])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/g;

function highlightJson(json: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;
  for (const match of json.matchAll(JSON_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) nodes.push(json.slice(lastIndex, start));
    const full = match[0];
    if (match[1] !== undefined) {
      if (match[2] !== undefined) {
        nodes.push(
          <span key={key++} className={TOKEN_CLASS.property}>
            {match[1]}
          </span>,
        );
        nodes.push(
          <span key={key++} className={TOKEN_CLASS.punctuation}>
            {match[2]}
          </span>,
        );
      } else {
        nodes.push(
          <span key={key++} className={TOKEN_CLASS.string}>
            {match[1]}
          </span>,
        );
      }
    } else if (full === "true" || full === "false" || full === "null") {
      nodes.push(
        <span key={key++} className={TOKEN_CLASS.boolean}>
          {full}
        </span>,
      );
    } else if (/^-?\d/.test(full)) {
      nodes.push(
        <span key={key++} className={TOKEN_CLASS.number}>
          {full}
        </span>,
      );
    } else {
      nodes.push(
        <span key={key++} className={TOKEN_CLASS.punctuation}>
          {full}
        </span>,
      );
    }
    lastIndex = start + full.length;
  }
  if (lastIndex < json.length) nodes.push(json.slice(lastIndex));
  return nodes;
}

export function AstView({ ast }: { ast: RulesetAst | null }) {
  const json = useMemo(() => (ast ? JSON.stringify(ast, null, 2) : null), [ast]);
  const highlighted = useMemo(() => (json ? highlightJson(json) : null), [json]);

  if (!json || !highlighted) {
    return (
      <div className="flex h-[30rem] items-center justify-center rounded-lg border border-dashed border-border bg-background/40 p-6 text-center text-xs text-muted-foreground">
        Fix syntax errors to view the JSON AST.
      </div>
    );
  }
  return (
    <div className="relative">
      <CopyButton value={json} label="Copy JSON" className="absolute top-2 right-4 z-10" />
      <pre className="h-[30rem] overflow-auto rounded-lg border border-input bg-background/85 px-3 py-2 font-mono text-xs leading-5 text-foreground">
        {highlighted}
      </pre>
    </div>
  );
}
