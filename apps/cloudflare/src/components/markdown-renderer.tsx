import * as React from "react";
import { Link } from "@tanstack/react-router";
import { CopyButton } from "@/components/copy-button.tsx";
import { MermaidDiagram } from "@/components/mermaid-diagram.tsx";

export interface TocHeading {
  id: string;
  level: 2 | 3;
  text: string;
}

export function slugifyHeading(raw: string): string {
  return raw
    .replace(/[`*_~[\]()]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function extractTocHeadings(markdown: string): TocHeading[] {
  const headings: TocHeading[] = [];
  const counts = new Map<string, number>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{2,3})\s+(.+?)\s*#*$/.exec(line);
    if (!m) continue;
    const level = m[1]!.length as 2 | 3;
    const text = m[2]!.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").trim();
    const base = slugifyHeading(text) || "section";
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    const id = seen === 0 ? base : `${base}-${seen + 1}`;
    headings.push({ id, level, text });
  }
  return headings;
}

function rewriteDocHref(rawHref: string): { internalDocSlug?: string; href: string; external: boolean } {
  const href = rawHref.trim();
  if (/^https?:\/\//i.test(href)) {
    return { href, external: true };
  }
  if (href.startsWith("#")) {
    return { href, external: false };
  }
  // Map docs/foo.md or ./foo.md or foo.md -> /docs/foo
  const mdMatch = /^(?:\.?\/)?(?:docs\/)?([a-z0-9_-]+)\.md(#.*)?$/i.exec(href);
  if (mdMatch) {
    const slug = mdMatch[1]!.toLowerCase();
    const hash = mdMatch[2] ?? "";
    return { internalDocSlug: slug, href: `/docs/${slug}${hash}`, external: false };
  }
  if (href === "llms.txt" || href === "/llms.txt") {
    return { internalDocSlug: "llms", href: "/docs/llms", external: false };
  }
  return { href, external: false };
}

/** Parse inline markdown: `code`, [label](href), **bold**, *italic*. */
function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)|\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const key = `${keyPrefix}-${idx++}`;
    if (match[1] !== undefined) {
      nodes.push(
        <code
          key={key}
          className="rounded border border-border/70 bg-muted/80 px-1.5 py-0.5 font-mono text-[0.84em] break-words text-primary dark:text-pink-200"
        >
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = renderInline(match[2], `${key}-lbl`);
      const target = rewriteDocHref(match[3]);
      if (target.internalDocSlug && !target.href.includes("#")) {
        nodes.push(
          <Link
            key={key}
            to="/docs/$slug"
            params={{ slug: target.internalDocSlug }}
            className="font-medium text-primary underline decoration-primary/40 underline-offset-4 transition-colors hover:decoration-primary"
          >
            {label}
          </Link>,
        );
      } else {
        nodes.push(
          <a
            key={key}
            href={target.href}
            target={target.external ? "_blank" : undefined}
            rel={target.external ? "noreferrer" : undefined}
            className="font-medium text-primary underline decoration-primary/40 underline-offset-4 transition-colors hover:decoration-primary"
          >
            {label}
          </a>,
        );
      }
    } else if (match[4] !== undefined) {
      nodes.push(
        <strong key={key} className="font-semibold text-foreground">
          {renderInline(match[4], `${key}-b`)}
        </strong>,
      );
    } else if (match[5] !== undefined) {
      nodes.push(
        <em key={key} className="italic text-foreground/90">
          {renderInline(match[5], `${key}-i`)}
        </em>,
      );
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
    } else if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

interface ListItem {
  indent: number;
  text: string;
}

export function MarkdownRenderer({ markdown }: { markdown: string }) {
  const lines = markdown.split(/\r?\n/);
  const blocks: React.ReactNode[] = [];
  const headingCounts = new Map<string, number>();

  const nextHeadingId = (rawText: string) => {
    const clean = rawText.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").trim();
    const base = slugifyHeading(clean) || "section";
    const seen = headingCounts.get(base) ?? 0;
    headingCounts.set(base, seen + 1);
    return seen === 0 ? base : `${base}-${seen + 1}`;
  };

  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([a-zA-Z0-9_+-]*)/.exec(trimmed);
    if (fenceMatch) {
      const lang = fenceMatch[1] || "text";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++; // skip closing fence
      const code = codeLines.join("\n");
      const key = `b-${blockIdx++}`;
      if (lang === "mermaid") {
        blocks.push(<MermaidDiagram key={key} source={code} />);
        continue;
      }
      blocks.push(
        <div
          key={key}
          className="my-5 overflow-hidden rounded-xl border border-border bg-background/85 shadow-sm"
        >
          <div className="flex items-center justify-between border-b border-border/80 bg-card/70 px-3.5 py-1.5">
            <span className="font-mono text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              {lang}
            </span>
            <CopyButton value={code} label="Copy" />
          </div>
          <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed text-zinc-100">
            <code>{code}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
      blocks.push(<hr key={`b-${blockIdx++}`} className="my-8 border-border/80" />);
      i++;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,4})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const rawText = headingMatch[2]!;
      const id = nextHeadingId(rawText);
      const key = `b-${blockIdx++}`;
      if (level === 1) {
        blocks.push(
          <h1
            key={key}
            id={id}
            className="mb-4 scroll-mt-28 text-2xl font-bold tracking-tight break-words text-foreground sm:text-4xl lg:scroll-mt-20"
          >
            {renderInline(rawText, key)}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2
            key={key}
            id={id}
            className="group mt-10 mb-3 scroll-mt-28 border-b border-border/70 pb-2 text-lg font-semibold tracking-tight break-words text-foreground sm:text-xl lg:scroll-mt-20"
          >
            <a href={`#${id}`} className="hover:text-primary">
              {renderInline(rawText, key)}
              <span className="ml-2 text-primary/0 transition-colors group-hover:text-primary/70">
                #
              </span>
            </a>
          </h2>,
        );
      } else if (level === 3) {
        blocks.push(
          <h3
            key={key}
            id={id}
            className="group mt-7 mb-2.5 scroll-mt-28 text-base font-semibold tracking-tight break-words text-foreground lg:scroll-mt-20"
          >
            <a href={`#${id}`} className="hover:text-primary">
              {renderInline(rawText, key)}
              <span className="ml-1.5 text-primary/0 transition-colors group-hover:text-primary/70">
                #
              </span>
            </a>
          </h3>,
        );
      } else {
        blocks.push(
          <h4
            key={key}
            id={id}
            className="mt-5 mb-2 scroll-mt-28 text-sm font-semibold break-words text-foreground lg:scroll-mt-20"
          >
            {renderInline(rawText, key)}
          </h4>,
        );
      }
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i++;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <blockquote
          key={key}
          className="my-5 rounded-r-lg border-l-2 border-primary bg-primary/8 px-4 py-3 text-sm leading-relaxed text-muted-foreground"
        >
          {quoteLines.map((ql, qi) => (
            <p key={`${key}-q-${qi}`} className={qi > 0 ? "mt-1.5" : undefined}>
              {renderInline(ql, `${key}-q-${qi}`)}
            </p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // GFM Table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(trimmed);
      i += 2; // skip header + separator
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes("|")) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <div
          key={key}
          className="my-5 overflow-x-auto rounded-xl border border-border bg-card/60"
        >
          <table className="w-full text-left text-xs sm:text-sm">
            <thead>
              <tr className="border-b border-border bg-background/70 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                {headers.map((h, hi) => (
                  <th key={`${key}-h-${hi}`} className="px-3.5 py-2.5 whitespace-nowrap">
                    {renderInline(h, `${key}-h-${hi}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {rows.map((row, ri) => (
                <tr key={`${key}-r-${ri}`} className="align-top hover:bg-muted/25">
                  {headers.map((_, ci) => (
                    <td
                      key={`${key}-c-${ri}-${ci}`}
                      className="px-3.5 py-2.5 leading-relaxed text-muted-foreground"
                    >
                      {renderInline(row[ci] ?? "", `${key}-c-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: ListItem[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        const m = /^(\s*)[-*+]\s+(.*)$/.exec(lines[i]!)!;
        items.push({ indent: m[1]!.length, text: m[2]! });
        i++;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <ul key={key} className="my-4 space-y-1.5 text-sm leading-relaxed text-muted-foreground">
          {items.map((it, ii) => (
            <li
              key={`${key}-li-${ii}`}
              style={{ marginLeft: it.indent > 0 ? `${Math.min(it.indent, 6) * 0.5}rem` : undefined }}
              className="flex gap-2.5"
            >
              <span className="mt-2 size-1.5 shrink-0 rounded-full bg-primary/70" aria-hidden="true" />
              <span className="min-w-0 flex-1">{renderInline(it.text, `${key}-li-${ii}`)}</span>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: ListItem[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        const m = /^(\s*)\d+\.\s+(.*)$/.exec(lines[i]!)!;
        items.push({ indent: m[1]!.length, text: m[2]! });
        i++;
      }
      const key = `b-${blockIdx++}`;
      blocks.push(
        <ol
          key={key}
          className="my-4 list-decimal space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground marker:font-mono marker:text-primary/80"
        >
          {items.map((it, ii) => (
            <li key={`${key}-ol-${ii}`} className="pl-1">
              {renderInline(it.text, `${key}-ol-${ii}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (accumulate contiguous normal lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^```/.test(lines[i]!.trim()) &&
      !/^#{1,4}\s+/.test(lines[i]!.trim()) &&
      !/^>/.test(lines[i]!.trim()) &&
      !/^(?:---|\*\*\*|___)\s*$/.test(lines[i]!.trim()) &&
      !/^\s*[-*+]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !(lines[i]!.trim().includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!.trim());
      i++;
    }
    const key = `b-${blockIdx++}`;
    blocks.push(
      <p key={key} className="my-4 text-sm leading-7 text-muted-foreground sm:text-[15px]">
        {renderInline(paraLines.join(" "), key)}
      </p>,
    );
  }

  return <article className="min-w-0">{blocks}</article>;
}
