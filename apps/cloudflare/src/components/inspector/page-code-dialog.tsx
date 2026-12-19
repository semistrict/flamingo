import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Code2, ExternalLink, Eye, Loader2, RotateCcw, Save } from "lucide-react";
import type { ConsolePageSummary } from "@/api/console-databases-api.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError, type ConsoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

export interface PageCodeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  databaseId: string;
  page: ConsolePageSummary | null;
  liveUrl: string;
  sessionId?: string | null;
  onSaved: () => void;
}

const textEncoder = new TextEncoder();

const PREVIEW_CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`;

function withPreviewCsp(html: string): string {
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertAt)}${PREVIEW_CSP_META}${html.slice(insertAt)}`;
  }
  const doctypeMatch = /^\s*<!doctype\b[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const insertAt = doctypeMatch.index + doctypeMatch[0].length;
    return `${html.slice(0, insertAt)}${PREVIEW_CSP_META}${html.slice(insertAt)}`;
  }
  return `${PREVIEW_CSP_META}${html}`;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function pageTitleLabel(page: ConsolePageSummary | null): string {
  if (!page) return "Page Code";
  if (page.title) return page.title;
  return page.route === "/" || page.route === "/index.html" ? "Home" : page.route || page.id;
}

function unwrapPageSummary(data: unknown): ConsolePageSummary | null {
  if (!data || typeof data !== "object") return null;
  if ("page" in data && data.page && typeof data.page === "object") return data.page as ConsolePageSummary;
  if ("id" in data && "version" in data) return data as ConsolePageSummary;
  return null;
}

const pageEndpoint = (databaseId: string, pageId: string) =>
  `/api/console/databases/${encodeURIComponent(databaseId)}/pages/${encodeURIComponent(pageId)}`;

function ErrorAlert({ error, onRetry }: { error: ConsoleApiError; onRetry?: () => void }) {
  return (
    <Alert variant="destructive" className="max-h-40 shrink-0 overflow-y-auto">
      <div className="min-w-0 space-y-1">
        <p className="font-medium break-words whitespace-pre-wrap">{error.message}</p>
        {error.hint && <p className="text-xs opacity-90">{error.hint}</p>}
      </div>
      {onRetry && (
        <Button type="button" size="xs" variant="outline" onClick={onRetry}>
          <RotateCcw className="size-3" /><span>Retry</span>
        </Button>
      )}
    </Alert>
  );
}

export function PageCodeDialog({
  open, onOpenChange, databaseId, page, liveUrl, sessionId, onSaved,
}: PageCodeDialogProps) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<ConsoleApiError | null>(null);
  const [saveError, setSaveError] = useState<ConsoleApiError | null>(null);
  const [loadedBody, setLoadedBody] = useState("");
  const [body, setBody] = useState("");
  const [loadedVersion, setLoadedVersion] = useState<number>(1);
  const [showPreview, setShowPreview] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const pageId = page?.id ?? null;
  const initialVersionRef = useRef(page?.version ?? 1);
  initialVersionRef.current = page?.version ?? 1;
  const isHtml = Boolean(page?.contentType.toLowerCase().includes("text/html"));
  const dirty = !loading && !loadError && body !== loadedBody;
  const displayTitle = pageTitleLabel(page);
  const effectiveLiveUrl = page?.url ?? liveUrl;

  const stats = useMemo(
    () => ({ lines: body.length === 0 ? 0 : body.split("\n").length, bytes: textEncoder.encode(body).length }),
    [body],
  );

  const previewSrcDoc = useMemo(
    () => (isHtml && showPreview ? withPreviewCsp(body) : ""),
    [body, isHtml, showPreview],
  );

  const loadPageSource = useCallback(async () => {
    if (!pageId) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    try {
      const res = await fetch(pageEndpoint(databaseId, pageId), {
        signal: controller.signal,
        headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
      });
      const json = await res.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      if (!res.ok) {
        setLoadError(consoleApiError(json, res.status));
        return;
      }
      const loaded = unwrapPageSummary(json);
      if (!loaded) {
        setLoadError({ code: null, message: "Server returned an unexpected page payload.", hint: "Refresh the Pages list and try again." });
        return;
      }
      if (loaded.storage !== "inline" || typeof loaded.body !== "string") {
        setLoadError({ code: null, message: "This page is not stored as editable inline source.", hint: "Asset-backed pages can be updated via the CLI (pages push)." });
        return;
      }
      setLoadedBody(loaded.body);
      setBody(loaded.body);
      setLoadedVersion(loaded.version);
    } catch (err) {
      if (!controller.signal.aborted) {
        setLoadError({ code: null, message: err instanceof Error ? err.message : "Network error while loading page source.", hint: "Check your connection and retry." });
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [databaseId, pageId, sessionId]);

  useEffect(() => {
    if (!open || !pageId) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }
    setLoadedBody("");
    setBody("");
    setLoadedVersion(initialVersionRef.current);
    setShowPreview(false);
    void loadPageSource();
    return () => { abortRef.current?.abort(); abortRef.current = null; };
  }, [open, pageId, loadPageSource]);

  const handleSave = useCallback(async () => {
    if (!pageId || loading || saving || loadError || !dirty) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await fetch(pageEndpoint(databaseId, pageId), {
        method: "PATCH",
        headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json", Accept: "application/json" }),
        body: JSON.stringify({ body, ifVersion: loadedVersion }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setSaveError(consoleApiError(json, res.status));
        return;
      }
      const nextVersion = unwrapPageSummary(json)?.version ?? loadedVersion + 1;
      setLoadedBody(body);
      setLoadedVersion(nextVersion);
      toastManager.add({ title: `Saved "${displayTitle}" (v${nextVersion})`, type: "success" });
      onSaved();
    } catch (err) {
      setSaveError({ code: null, message: err instanceof Error ? err.message : "Network error while saving page.", hint: "Your edits are still here. Retry when connected." });
    } finally {
      setSaving(false);
    }
  }, [body, databaseId, dirty, displayTitle, loadError, loadedVersion, loading, onSaved, pageId, saving, sessionId]);

  function handleKeyDown(e: KeyboardEvent<HTMLElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void handleSave();
    }
  }

  return (
    <Dialog open={open && page !== null} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent
        onKeyDown={handleKeyDown}
        className="h-[min(90dvh,840px)] max-h-[92dvh] w-[min(96vw,64rem)] max-w-5xl gap-3 overflow-hidden p-4 sm:p-5"
      >
        <DialogHeader className="shrink-0 pr-10">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <DialogTitle className="flex items-center gap-2 truncate">
                <Code2 className="size-4 shrink-0 text-primary" />
                <span className="truncate">{displayTitle}</span>
              </DialogTitle>
              <code className="rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs text-foreground">
                {page?.route || "/"}
              </code>
              <Badge variant="outline" className="font-mono text-[11px]">v{loadedVersion}</Badge>
              {dirty && <Badge variant="default" className="text-[11px]">Unsaved changes</Badge>}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {isHtml && (
                <Button
                  type="button"
                  size="xs"
                  variant={showPreview ? "secondary" : "outline"}
                  aria-pressed={showPreview}
                  onClick={() => setShowPreview((prev) => !prev)}
                  disabled={loading || Boolean(loadError)}
                >
                  <Eye className="size-3.5" />
                  <span>{showPreview ? "Hide Preview" : "Split Preview"}</span>
                </Button>
              )}
              <Button size="xs" variant="outline" render={<a href={effectiveLiveUrl} target="_blank" rel="noreferrer" />}>
                <ExternalLink className="size-3.5" /><span>Open Live</span>
              </Button>
            </div>
          </div>
          <DialogDescription className="truncate text-xs">
            Editing inline source (<span className="font-mono">{page?.contentType.split(";")[0] ?? "text/html"}</span>). Press <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">⌘S</kbd> / <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px]">Ctrl+S</kbd> to save.
          </DialogDescription>
        </DialogHeader>

        {loadError && <ErrorAlert error={loadError} onRetry={() => void loadPageSource()} />}
        {saveError && <ErrorAlert error={saveError} />}

        {loading ? (
          <div className="flex min-h-0 flex-1 items-center justify-center rounded-lg border border-border bg-muted/25 text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin text-primary" />
            <span>Loading latest page source…</span>
          </div>
        ) : !loadError ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                <span>{stats.lines} {stats.lines === 1 ? "line" : "lines"}</span>
                <span className="text-border">·</span>
                <span>{formatByteSize(stats.bytes)}</span>
              </div>
              {dirty && (
                <Button type="button" size="xs" variant="ghost" disabled={saving} onClick={() => { setBody(loadedBody); setSaveError(null); }}>
                  <RotateCcw className="size-3" /><span>Revert</span>
                </Button>
              )}
            </div>

            <div className={`grid min-h-0 flex-1 gap-3 ${isHtml && showPreview ? "grid-cols-1 lg:grid-cols-2" : "grid-cols-1"}`}>
              <textarea
                aria-label={`Source code for ${displayTitle}`}
                value={body}
                onChange={(e) => { setBody(e.target.value); if (saveError) setSaveError(null); }}
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={saving}
                className="min-h-0 w-full flex-1 resize-none rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed text-foreground transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
              />

              {isHtml && showPreview && (
                <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-card">
                  <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/40 px-3 py-1.5 text-[11px] text-muted-foreground">
                    <span className="font-medium text-foreground">Static HTML Preview</span>
                    <span className="truncate">
                      Live data (<code className="font-mono">createSiteClient()</code>) runs on the live site link.
                    </span>
                  </div>
                  <iframe
                    title={`Preview of ${displayTitle}`}
                    sandbox=""
                    srcDoc={previewSrcDoc}
                    className="min-h-0 w-full flex-1 bg-white"
                  />
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="min-h-0 flex-1" />
        )}

        <DialogFooter className="shrink-0 justify-between pt-1">
          <span className="text-xs text-muted-foreground">
            {dirty ? "Unsaved changes ready to publish." : !loading && !loadError ? "All changes saved." : ""}
          </span>
          <div className="flex items-center gap-2">
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>Close</DialogClose>
            <Button type="button" disabled={loading || saving || Boolean(loadError) || !dirty} onClick={() => void handleSave()}>
              {saving ? <><Loader2 className="size-4 animate-spin" /><span>Saving…</span></> : <><Save className="size-4" /><span>Save Code</span></>}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
