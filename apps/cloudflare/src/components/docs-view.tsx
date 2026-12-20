import { useEffect, useMemo, useState } from "react";
import { DOC_SECTIONS } from "@flamingo/protocol";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Bot,
  ChevronDown,
  FileText,
  Menu,
  Search,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import { DOC_PAGES, type DocPage } from "@/docs-bundle.ts";
import { STARTER_SUMMARIES } from "virtual:flamingo-starters-meta";
import { DocsStartersStrip } from "@/components/docs-starters-strip.tsx";
import { extractTocHeadings, MarkdownRenderer } from "@/components/markdown-renderer.tsx";
import { CopyButton } from "@/components/copy-button.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card.tsx";
import { Input } from "@/components/ui/input.tsx";

function groupPages(pages: readonly DocPage[]) {
  return DOC_SECTIONS.map((section) => ({
    section,
    pages: pages.filter((p) => p.section === section),
  })).filter((g) => g.pages.length > 0);
}

interface DocsShellProps {
  activeSlug: string | null;
  children: React.ReactNode;
  rightRail?: React.ReactNode;
  rawUrl?: string;
}

function DocsShell({ activeSlug, children, rightRail, rawUrl }: DocsShellProps) {
  const [filter, setFilter] = useState("");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const filteredPages = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return DOC_PAGES;
    return DOC_PAGES.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q),
    );
  }, [filter]);

  const sections = useMemo(() => groupPages(filteredPages), [filteredPages]);
  const activePageTitle = activeSlug
    ? (DOC_PAGES.find((p) => p.slug === activeSlug)?.title ?? "Guides")
    : "Documentation Home";

  return (
    <div className="flex min-h-screen flex-col">
      {/* Top Docs Header */}
      <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2.5 px-4 py-3 sm:gap-3 sm:px-5">
          <div className="flex items-center gap-2.5">
            <Link
              to="/"
              className="flex items-center gap-2 text-base font-bold tracking-tight text-foreground transition-colors hover:text-primary"
            >
              <span className="text-lg" aria-hidden="true">
                🦩
              </span>
              <span>Flamingo</span>
            </Link>
            <span className="text-border">/</span>
            <Link to="/docs" className="inline-flex items-center gap-1.5">
              <Badge variant="outline" className="border-primary/40 bg-primary/10 text-primary dark:text-pink-200">
                <BookOpen className="mr-1 size-3" />
                Docs
              </Badge>
            </Link>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            {rawUrl && (
              <Button variant="outline" size="sm" render={<a href={rawUrl} />}>
                <FileText className="size-3.5" />
                <span>Raw .md</span>
              </Button>
            )}
            <Button variant="outline" size="sm" render={<a href="/llms.txt" />}>
              <FileText className="size-3.5" />
              <span>llms.txt</span>
            </Button>
            <Button variant="outline" size="sm" render={<Link to="/" />}>
              <ArrowLeft className="size-3.5" />
              <span>Console</span>
            </Button>
          </div>
        </div>
      </header>

      {/* 3-Column Docs Body */}
      <div className="mx-auto grid w-full max-w-[1440px] flex-1 grid-cols-1 gap-5 px-4 py-5 sm:px-5 sm:py-7 lg:grid-cols-[250px_minmax(0,1fr)] lg:gap-8 xl:grid-cols-[250px_minmax(0,1fr)_220px]">
        {/* Mobile Collapsible Docs Nav Toggle */}
        <div className="lg:hidden">
          <button
            type="button"
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((open) => !open)}
            className="flex w-full items-center justify-between gap-2 rounded-xl border border-border bg-card/85 px-3.5 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:border-primary/40"
          >
            <span className="flex min-w-0 items-center gap-2">
              {mobileNavOpen ? (
                <X className="size-4 shrink-0 text-primary" />
              ) : (
                <Menu className="size-4 shrink-0 text-primary" />
              )}
              <span className="truncate">{activePageTitle}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1 text-muted-foreground">
              <span>{mobileNavOpen ? "Close" : `Guides (${DOC_PAGES.length})`}</span>
              <ChevronDown
                className={`size-3.5 transition-transform ${mobileNavOpen ? "rotate-180" : ""}`}
              />
            </span>
          </button>
        </div>

        {/* Left Navigation Sidebar (collapsible on mobile, sticky on lg+) */}
        <aside
          className={`${
            mobileNavOpen
              ? "block rounded-xl border border-border bg-card/80 p-3.5"
              : "hidden"
          } lg:sticky lg:top-[68px] lg:block lg:h-[calc(100vh-88px)] lg:overflow-y-auto lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:pr-2`}
        >
          <div className="relative mb-4">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter docs…"
              className="h-9 pl-8 sm:h-8 sm:text-xs"
            />
          </div>

          <nav className="space-y-5">
            <div className="space-y-0.5">
              <Link
                to="/docs"
                onClick={() => setMobileNavOpen(false)}
                className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  activeSlug === null
                    ? "bg-primary/15 text-primary ring-1 ring-primary/35 dark:text-pink-100"
                    : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                }`}
              >
                <BookOpen className="size-3.5 shrink-0" />
                <span>Documentation Home</span>
              </Link>
              <Link
                to="/docs"
                hash="interactive-starters"
                onClick={() => setMobileNavOpen(false)}
                className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Sparkles className="size-3.5 shrink-0 text-primary" />
                  <span className="truncate">Interactive Starters</span>
                </span>
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {STARTER_SUMMARIES.length}
                </span>
              </Link>
            </div>

            {sections.map(({ section, pages }) => (
              <div key={section} className="space-y-1">
                <div className="px-2.5 text-[10px] font-semibold tracking-wider text-muted-foreground/75 uppercase">
                  {section}
                </div>
                <div className="flex flex-col gap-0.5">
                  {pages.map((p) => {
                    const active = p.slug === activeSlug;
                    return (
                      <Link
                        key={p.slug}
                        to="/docs/$slug"
                        params={{ slug: p.slug }}
                        onClick={() => setMobileNavOpen(false)}
                        className={`rounded-lg px-2.5 py-1.5 text-xs transition-colors ${
                          active
                            ? "bg-primary/15 font-medium text-primary ring-1 ring-primary/35 dark:text-pink-100"
                            : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                        }`}
                      >
                        {p.title}
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>
        </aside>

        {/* Main Documentation Content */}
        <main className="min-w-0 max-w-3xl pb-16">{children}</main>

        {/* Right TOC Rail */}
        {rightRail ? (
          <aside className="hidden xl:block">
            <div className="sticky top-[68px] max-h-[calc(100vh-88px)] overflow-y-auto pl-2">
              {rightRail}
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

export function DocsIndexView({
  origin,
  sessionId,
}: {
  origin?: string;
  sessionId?: string | null;
} = {}) {
  const sections = useMemo(() => groupPages(DOC_PAGES), []);
  const [resolvedOrigin, setResolvedOrigin] = useState<string | null>(origin ?? null);

  useEffect(() => {
    if (!origin && typeof window !== "undefined") {
      setResolvedOrigin(window.location.origin);
    }
  }, [origin]);

  const mcpUrl = resolvedOrigin ? `${resolvedOrigin}/mcp` : "/mcp";

  return (
    <DocsShell activeSlug={null} rawUrl="/llms.txt">
      <div className="space-y-8">
        <div className="space-y-4 border-b border-border/80 pb-6">
          <Badge variant="outline" className="border-primary/40 text-primary dark:text-pink-200">
            Flamingo Documentation
          </Badge>
          <h1 className="text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
            The backend built for agent interactions
          </h1>
          <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
            Connect a stock coding or chat agent with skills — no custom server required — or back
            a multi-user agent product where end users never even need to know Flamingo exists.
            Agents can fetch raw Markdown at{" "}
            <a
              href="/llms.txt"
              className="font-mono text-xs text-primary underline underline-offset-4"
            >
              /llms.txt
            </a>{" "}
            or{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-primary dark:text-pink-200">
              /docs/&lt;slug&gt;.md
            </code>
            .
          </p>

          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card/70 px-3 py-2 text-xs">
            <Sparkles className="size-3.5 shrink-0 text-primary" />
            <span className="text-muted-foreground">MCP Endpoint:</span>
            <code className="min-w-0 font-mono break-all text-foreground">
              {mcpUrl}
            </code>
            <div className="ml-auto shrink-0">
              <CopyButton value={mcpUrl} label="Copy URL" />
            </div>
          </div>
        </div>

        {/* Two Core Personas / Scenarios */}
        <section className="space-y-3">
          <h2 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            Pick Your Scenario
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <Link
              to="/docs/$slug"
              params={{ slug: "build-an-agent-board" }}
              className="group block"
            >
              <Card className="h-full border-primary/35 bg-primary/5 transition-colors group-hover:border-primary/65 group-hover:bg-primary/10">
                <CardHeader className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="outline" className="border-primary/40 text-[10px] text-primary dark:text-pink-200">
                      <Bot className="mr-1 size-3" />
                      Developer = User · Pure Skills
                    </Badge>
                    <ArrowRight className="size-4 text-primary transition-transform group-hover:translate-x-0.5" />
                  </div>
                  <CardTitle className="text-base text-foreground group-hover:text-primary dark:group-hover:text-pink-100">
                    Build an Agent Task Board (Zero Code)
                  </CardTitle>
                  <CardDescription className="text-xs leading-relaxed">
                    Use a coding agent + a single SKILL.md to build a full multi-agent board
                    (channels, threads, labels, atomic ifVersion claim leases, dependencies, and a
                    live UI) with zero custom backend code.
                  </CardDescription>
                </CardHeader>
                <CardContent className="pt-0 text-[11px] font-medium text-primary">
                  Includes copy-pasteable SKILL.md →
                </CardContent>
              </Card>
            </Link>

            <Link
              to="/docs/$slug"
              params={{ slug: "backing-end-user-agents" }}
              className="group block"
            >
              <Card className="h-full border-border bg-card/80 transition-colors group-hover:border-primary/50 group-hover:bg-card">
                <CardHeader className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="secondary" className="text-[10px]">
                      <Users className="mr-1 size-3" />
                      Developer → End Users
                    </Badge>
                    <ArrowRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                  </div>
                  <CardTitle className="text-base text-foreground group-hover:text-pink-100">
                    Back an Agent for End Users
                  </CardTitle>
                  <CardDescription className="text-xs leading-relaxed">
                    Power an agent whose end users don&apos;t even know Flamingo exists: per-user
                    nested isolation, AgentSessions (0..N humans), human approval guards, and
                    white-label live apps.
                  </CardDescription>
                </CardHeader>
                <CardContent className="pt-0 text-[11px] font-medium text-muted-foreground group-hover:text-primary">
                  Per-user rules, sessions &amp; approvals →
                </CardContent>
              </Card>
            </Link>
          </div>
        </section>

        {/* Interactive 1-Click Starter Gallery Showcase */}
        <DocsStartersStrip sessionId={sessionId} />

        {sections.map(({ section, pages }) => (
          <section key={section} className="space-y-3">
            <h2 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
              {section}
            </h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {pages.map((p) => (
                <Link
                  key={p.slug}
                  to="/docs/$slug"
                  params={{ slug: p.slug }}
                  className="group block"
                >
                  <Card className="h-full transition-colors group-hover:border-primary/50 group-hover:bg-card">
                    <CardHeader className="space-y-1.5">
                      <CardTitle className="flex items-center justify-between gap-2 text-sm text-foreground group-hover:text-pink-100">
                        <span>{p.title}</span>
                        <ArrowRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                      </CardTitle>
                      <CardDescription className="text-xs leading-relaxed">
                        {p.description}
                      </CardDescription>
                    </CardHeader>
                  </Card>
                </Link>
              ))}
            </div>
          </section>
        ))}
      </div>
    </DocsShell>
  );
}

export function DocsArticleView({
  page,
  sessionId,
}: {
  page: DocPage;
  sessionId?: string | null;
}) {
  const headings = useMemo(() => extractTocHeadings(page.markdown), [page.markdown]);

  const idx = DOC_PAGES.findIndex((p) => p.slug === page.slug);
  const prevPage = idx > 0 ? DOC_PAGES[idx - 1]! : null;
  const nextPage = idx >= 0 && idx < DOC_PAGES.length - 1 ? DOC_PAGES[idx + 1]! : null;
  const rawUrl = page.slug === "llms" ? "/llms.txt" : `/docs/${page.slug}.md`;

  const rightRail =
    headings.length > 0 ? (
      <div className="space-y-2.5 border-l border-border/70 pl-4">
        <div className="text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
          On this page
        </div>
        <nav className="flex flex-col gap-1.5">
          {headings.map((h) => (
            <a
              key={h.id}
              href={`#${h.id}`}
              className={`text-xs leading-snug text-muted-foreground transition-colors hover:text-primary ${
                h.level === 3 ? "pl-3 text-[11px]" : ""
              }`}
            >
              {h.text}
            </a>
          ))}
        </nav>
      </div>
    ) : null;

  return (
    <DocsShell activeSlug={page.slug} rightRail={rightRail} rawUrl={rawUrl}>
      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="secondary" className="text-[10px]">
          {page.section}
        </Badge>
        <span className="font-mono text-[11px]">{rawUrl}</span>
      </div>

      <MarkdownRenderer markdown={page.markdown} />

      {page.slug === "getting-started" && (
        <DocsStartersStrip
          compact
          sessionId={sessionId}
          className="mt-10 border-t border-border/80 pt-8"
        />
      )}

      {/* Prev / Next navigation */}
      <div className="mt-12 grid gap-3 border-t border-border/80 pt-6 sm:grid-cols-2">
        {prevPage ? (
          <Link
            to="/docs/$slug"
            params={{ slug: prevPage.slug }}
            className="group flex flex-col gap-1 rounded-xl border border-border bg-card/60 p-4 transition-colors hover:border-primary/45"
          >
            <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <ArrowLeft className="size-3" />
              Previous
            </span>
            <span className="text-sm font-medium text-foreground group-hover:text-pink-100">
              {prevPage.title}
            </span>
          </Link>
        ) : (
          <div />
        )}
        {nextPage ? (
          <Link
            to="/docs/$slug"
            params={{ slug: nextPage.slug }}
            className="group flex flex-col items-end gap-1 rounded-xl border border-border bg-card/60 p-4 text-right transition-colors hover:border-primary/45"
          >
            <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
              Next
              <ArrowRight className="size-3" />
            </span>
            <span className="text-sm font-medium text-foreground group-hover:text-pink-100">
              {nextPage.title}
            </span>
          </Link>
        ) : null}
      </div>
    </DocsShell>
  );
}
