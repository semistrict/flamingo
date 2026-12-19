import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ChevronRight, Code2, ExternalLink, File, FileCode2, Globe, Pencil, Plus, Search, Trash2 } from "lucide-react";
import type { ConsoleDatabasePagesResponse, ConsolePageSummary } from "@/api/console-databases-api.ts";
import { CopyButton } from "@/components/copy-button";
import { PageCodeDialog } from "@/components/inspector/page-code-dialog";
import { CreatePageDialog, DeletePageAlertDialog, EditPageDialog } from "@/components/inspector/page-dialogs";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";
import { resolveDatabaseSiteBaseUrl } from "@/lib/site-url.ts";

export interface PagesPanelProps {
  databaseId: string;
  databaseName: string;
  orgId: string;
  orgSlug: string | null;
  databaseSlug: string | null;
  siteSubdomainBase: string | null;
  origin: string;
  sessionId?: string | null;
  liveVersion?: number;
  onPagesChanged?: () => void;
}

type PageFilter = "all" | "html" | "assets";

const isHtmlPage = (page: ConsolePageSummary) => page.contentType.toLowerCase().includes("text/html");

function formatBytes(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes)) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUpdatedAt(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function pageDisplayTitle(page: ConsolePageSummary): { label: string; untitled: boolean } {
  if (page.title) return { label: page.title, untitled: false };
  if (page.route === "/" || page.route === "/index.html") return { label: "Home", untitled: true };
  return { label: page.route || page.id, untitled: true };
}

function PageRow({
  page, fallbackBaseUrl, onEditCode, onEdit, onDelete,
}: {
  page: ConsolePageSummary;
  fallbackBaseUrl: string;
  onEditCode: (page: ConsolePageSummary) => void;
  onEdit: (page: ConsolePageSummary) => void;
  onDelete: (page: ConsolePageSummary) => void;
}) {
  const html = isHtmlPage(page);
  const { label, untitled } = pageDisplayTitle(page);
  const liveUrl = page.url ?? `${fallbackBaseUrl.replace(/\/+$/, "")}/${page.route.replace(/^\/+/, "")}`;
  const sizeLabel = formatBytes(page.sizeBytes);

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border/85 bg-card/85 p-3.5 transition-colors hover:border-border sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          {html ? <FileCode2 className="size-4 shrink-0 text-primary" /> : <File className="size-4 shrink-0 text-muted-foreground" />}
          <span className={`truncate text-sm font-semibold ${untitled ? "text-foreground/85" : "text-foreground"}`}>{label}</span>
          <code className="rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs text-foreground">{page.route || "/"}</code>
          {page.theme !== "inherit" && <Badge variant="outline" className="text-[11px]">theme: {page.theme}</Badge>}
          {page.spaFallback && <Badge variant="default" className="text-[11px]">SPA</Badge>}
          {page.hideChrome && <Badge variant="secondary" className="text-[11px]">No chrome</Badge>}
          {page.storage === "asset" && <Badge variant="outline" className="text-[11px]">Asset</Badge>}
        </div>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono text-[11px]">{page.contentType.split(";")[0]}</span>
          {sizeLabel && <><span className="text-border">·</span><span>{sizeLabel}</span></>}
          <span className="text-border">·</span>
          <span title={page.updatedAt}>Updated {formatUpdatedAt(page.updatedAt)}</span>
          <span className="text-border">·</span>
          <span className="font-mono text-[11px]">v{page.version}</span>
        </div>

        {page.aliases.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <span className="text-[11px] text-muted-foreground">Prior redirects:</span>
            {page.aliases.map((alias) => (
              <Badge key={alias} variant="outline" className="font-mono text-[11px]">
                <span>{alias.startsWith("/") ? alias : `/${alias}`}</span>
                <ArrowRight className="size-2.5" />
                <span>308</span>
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <Button size="xs" variant="outline" render={<a href={liveUrl} target="_blank" rel="noreferrer" />}>
          <ExternalLink className="size-3" /><span>Open</span>
        </Button>
        <CopyButton value={liveUrl} label="Copy" copiedLabel="Copied" aria-label={`Copy live URL for ${page.route}`} />
        {page.storage === "inline" && (
          <Button type="button" size="xs" variant="outline" onClick={() => onEditCode(page)}>
            <Code2 className="size-3" /><span>Edit Code</span>
          </Button>
        )}
        <Button type="button" size="xs" variant="outline" onClick={() => onEdit(page)}>
          <Pencil className="size-3" /><span>Edit Title &amp; Slug</span>
        </Button>
        <Button type="button" size="xs" variant="destructive" aria-label={`Delete ${page.route}`} onClick={() => onDelete(page)}>
          <Trash2 className="size-3" /><span>Delete</span>
        </Button>
      </div>
    </div>
  );
}

export function PagesPanel({
  databaseId, databaseName, orgId, orgSlug, databaseSlug, siteSubdomainBase, origin, sessionId, liveVersion, onPagesChanged,
}: PagesPanelProps) {
  const [data, setData] = useState<ConsoleDatabasePagesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<PageFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [codeTarget, setCodeTarget] = useState<ConsolePageSummary | null>(null);
  const [editTarget, setEditTarget] = useState<ConsolePageSummary | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ConsolePageSummary | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastLiveVersionRef = useRef(liveVersion ?? 0);

  const siteBaseUrl = useMemo(
    () => resolveDatabaseSiteBaseUrl({ origin, subdomainBase: siteSubdomainBase, orgId, orgSlug, databaseId, databaseSlug: data?.databaseSlug ?? databaseSlug }),
    [origin, siteSubdomainBase, orgId, orgSlug, databaseId, data?.databaseSlug, databaseSlug],
  );

  const load = useCallback(async (opts?: { isRefresh?: boolean }) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;
    if (!opts?.isRefresh) setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/pages`, {
        signal,
        headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
      });
      const body = await res.json().catch(() => ({}));
      if (signal.aborted) return;
      if (!res.ok) {
        const parsed = consoleApiError(body, res.status);
        throw new Error(parsed.hint ? `${parsed.message} (${parsed.hint})` : parsed.message);
      }
      setData(body as ConsoleDatabasePagesResponse);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (!signal.aborted) setLoading(false);
    }
  }, [databaseId, sessionId]);

  useEffect(() => {
    setData(null);
    void load();
    return () => { abortRef.current?.abort(); abortRef.current = null; };
  }, [load]);

  useEffect(() => {
    const version = liveVersion ?? 0;
    if (version === 0) {
      lastLiveVersionRef.current = 0;
      return;
    }
    if (version === lastLiveVersionRef.current) return;
    lastLiveVersionRef.current = version;
    const timer = setTimeout(() => {
      void load({ isRefresh: true });
    }, 150);
    return () => clearTimeout(timer);
  }, [liveVersion, load]);

  const pages = data?.pages ?? [];
  const htmlPages = useMemo(() => pages.filter(isHtmlPage), [pages]);
  const staticAssets = useMemo(() => pages.filter((p) => !isHtmlPage(p)), [pages]);
  const hasRootPage = useMemo(() => pages.some((p) => p.route === "/" || p.route === "/index.html"), [pages]);

  const needle = searchQuery.trim().toLowerCase();
  const matchesSearch = useCallback(
    (page: ConsolePageSummary) =>
      !needle ||
      (page.title ?? "").toLowerCase().includes(needle) ||
      (page.slug ?? "").toLowerCase().includes(needle) ||
      page.route.toLowerCase().includes(needle) ||
      page.aliases.some((a) => a.toLowerCase().includes(needle)),
    [needle],
  );

  const visibleHtml = useMemo(() => htmlPages.filter(matchesSearch), [htmlPages, matchesSearch]);
  const visibleAssets = useMemo(() => staticAssets.filter(matchesSearch), [staticAssets, matchesSearch]);
  const liveSiteUrl = data?.siteUrl ?? siteBaseUrl;
  const codeLiveUrl = codeTarget
    ? codeTarget.url ?? `${siteBaseUrl.replace(/\/+$/, "")}/${codeTarget.route.replace(/^\/+/, "")}`
    : liveSiteUrl;
  const effectiveSlug = data?.databaseSlug ?? databaseSlug;
  const noMatches =
    (filter === "all" && visibleHtml.length === 0 && visibleAssets.length === 0) ||
    (filter === "html" && visibleHtml.length === 0) ||
    (filter === "assets" && visibleAssets.length === 0);

  function handleMutationSuccess() {
    void load({ isRefresh: true });
    onPagesChanged?.();
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <CardTitle className="flex flex-wrap items-center gap-2">
              <Globe className="size-4 text-primary" />
              <span>Hosted Pages</span>
              {!loading && data && <Badge variant="secondary">{pages.length} {pages.length === 1 ? "page" : "pages"}</Badge>}
              {effectiveSlug && <Badge variant="outline" className="font-mono text-[11px]">/{effectiveSlug}</Badge>}
            </CardTitle>
            <CardDescription className="flex flex-wrap items-center gap-2">
              <code className="max-w-full truncate rounded border border-border/80 bg-muted/50 px-2 py-0.5 font-mono text-xs text-foreground">
                {liveSiteUrl}
              </code>
            </CardDescription>
            {data?.databaseSlugAliases && data.databaseSlugAliases.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <span className="text-[11px] text-muted-foreground">Prior app slugs:</span>
                {data.databaseSlugAliases.map((alias) => (
                  <Badge key={alias} variant="outline" className="font-mono text-[11px]">
                    <span>/{alias}</span>
                    <ArrowRight className="size-2.5" />
                    <span>308</span>
                  </Badge>
                ))}
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton value={liveSiteUrl} size="sm" label="Copy URL" copiedLabel="Copied" aria-label="Copy live site URL" />
            {pages.length > 0 && (
              <Button size="sm" variant="outline" render={<a href={liveSiteUrl} target="_blank" rel="noreferrer" />}>
                <ExternalLink className="size-3.5" /><span>Open Live Site</span>
              </Button>
            )}
            <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" /><span>New Page</span>
            </Button>
          </div>
        </CardHeader>
      </Card>

      {error && (
        <Alert variant="destructive">
          <div className="min-w-0 space-y-1">
            <p className="font-medium">Could not load hosted pages</p>
            <p className="text-xs opacity-90">{error}</p>
          </div>
          <Button type="button" size="xs" variant="outline" onClick={() => void load({ isRefresh: true })}>Retry</Button>
        </Alert>
      )}

      {loading ? (
        <div className="space-y-2.5" aria-busy="true">
          {[0, 1, 2].map((i) => <div key={i} className="h-20 animate-pulse rounded-xl border border-border/70 bg-muted/50" />)}
        </div>
      ) : pages.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-start gap-3.5 py-6">
            <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <FileCode2 className="size-4 text-primary" /><span>No hosted pages published yet</span>
            </div>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Publish HTML apps, dashboards, and static assets directly inside <code className="font-mono text-xs">flamingo:pages</code>. Every page inherits your organization's theme and connects to this database automatically via <code className="font-mono text-xs">createSiteClient()</code>.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" size="sm" onClick={() => setCreateOpen(true)}>
                <Plus className="size-3.5" /><span>Create your first page</span>
              </Button>
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-1.5">
                <code className="font-mono text-xs text-foreground">npx @semistrict/flamingo pages push ./site</code>
                <CopyButton value="npx @semistrict/flamingo pages push ./site" label="Copy" />
              </div>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-card/70 p-1">
              {([["all", "All", pages.length], ["html", "HTML Pages", htmlPages.length], ["assets", "Static Assets", staticAssets.length]] as const).map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFilter(key)}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    filter === key ? "bg-primary/15 text-primary dark:text-pink-100" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  <span>{label}</span>
                  <span className="rounded-full bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">{count}</span>
                </button>
              ))}
            </div>
            <div className="relative w-full sm:w-72">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="Filter by title, slug, or route…" className="h-8 pl-8 text-xs" />
            </div>
          </div>

          {filter !== "assets" && visibleHtml.length > 0 && (
            <div className="space-y-2">
              {visibleHtml.map((page) => <PageRow key={page.id} page={page} fallbackBaseUrl={siteBaseUrl} onEditCode={setCodeTarget} onEdit={setEditTarget} onDelete={setDeleteTarget} />)}
            </div>
          )}

          {filter === "assets" && visibleAssets.length > 0 && (
            <div className="space-y-2">
              {visibleAssets.map((page) => <PageRow key={page.id} page={page} fallbackBaseUrl={siteBaseUrl} onEditCode={setCodeTarget} onEdit={setEditTarget} onDelete={setDeleteTarget} />)}
            </div>
          )}

          {filter === "all" && visibleAssets.length > 0 && (
            <details open={Boolean(needle) || visibleHtml.length === 0} className="group rounded-xl border border-border/80 bg-card/50">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-2.5 text-xs font-medium text-foreground select-none hover:bg-muted/40">
                <span className="inline-flex items-center gap-1.5">
                  <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-open:rotate-90" />
                  <File className="size-3.5 text-muted-foreground" />
                  <span>Static Assets</span>
                </span>
                <Badge variant="secondary" className="text-[11px]">{visibleAssets.length}</Badge>
              </summary>
              <div className="space-y-2 border-t border-border/70 p-3">
                {visibleAssets.map((page) => <PageRow key={page.id} page={page} fallbackBaseUrl={siteBaseUrl} onEditCode={setCodeTarget} onEdit={setEditTarget} onDelete={setDeleteTarget} />)}
              </div>
            </details>
          )}

          {noMatches && (
            <Card>
              <CardContent className="py-8 text-center text-sm text-muted-foreground">
                No pages match <code className="font-mono text-xs">{searchQuery || filter}</code>.
              </CardContent>
            </Card>
          )}
        </div>
      )}

      <CreatePageDialog open={createOpen} databaseId={databaseId} databaseName={databaseName} siteBaseUrl={siteBaseUrl} hasRootPage={hasRootPage} sessionId={sessionId} onOpenChange={setCreateOpen} onCreated={handleMutationSuccess} />
      <PageCodeDialog open={codeTarget !== null} onOpenChange={(open) => { if (!open) setCodeTarget(null); }} databaseId={databaseId} page={codeTarget} liveUrl={codeLiveUrl} sessionId={sessionId} onSaved={handleMutationSuccess} />
      <EditPageDialog page={editTarget} databaseId={databaseId} siteBaseUrl={siteBaseUrl} sessionId={sessionId} onClose={() => setEditTarget(null)} onSaved={handleMutationSuccess} />
      <DeletePageAlertDialog page={deleteTarget} databaseId={databaseId} sessionId={sessionId} onClose={() => setDeleteTarget(null)} onDeleted={handleMutationSuccess} />
    </div>
  );
}
