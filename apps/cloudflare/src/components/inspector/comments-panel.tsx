import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, Loader2, MapPin,
  MessageSquare, Quote, RefreshCw, RotateCcw, Search, Trash2,
} from "lucide-react";
import type {
  ConsoleCommentAuthor, ConsoleCommentReaction, ConsoleCommentReply,
  ConsoleCommentThread, ConsoleDatabaseCommentsResponse,
} from "@/api/console-comments-api.ts";
import { Alert } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";

export interface CommentsPanelProps { databaseId: string; sessionId?: string | null; }
type StatusFilter = "open" | "resolved" | "all";
type CommentsResponse = ConsoleDatabaseCommentsResponse & { truncated?: boolean };
type DeleteTarget =
  | { kind: "thread"; thread: ConsoleCommentThread }
  | { kind: "reply"; thread: ConsoleCommentThread; reply: ConsoleCommentReply };

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return "just now";
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  if (sec < 86400 * 7) return `${Math.floor(sec / 86400)}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function AuthorLine({ author, timestamp }: { author: ConsoleCommentAuthor; timestamp: string }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs">
      <span className="font-semibold text-foreground">{author.name}</span>
      {author.isAgent && (
        <Badge variant="default" className="px-1.5 py-0 text-[10px]"><Bot className="size-2.5" /><span>Agent</span></Badge>
      )}
      {author.isOwner && !author.isAgent && <Badge variant="outline" className="px-1.5 py-0 text-[10px]">Owner</Badge>}
      <span className="text-border">·</span>
      <span className="text-muted-foreground" title={timestamp}>{formatRelativeTime(timestamp)}</span>
    </div>
  );
}

function ReactionPills({ reactions }: { reactions: readonly ConsoleCommentReaction[] }) {
  if (!reactions.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
      {reactions.map((r) => (
        <span key={r.emoji} className="inline-flex items-center gap-1 rounded-full border border-border/80 bg-muted/50 px-2 py-0.5 text-[11px] text-foreground">
          <span>{r.emoji}</span>
          <span className="font-mono text-[10px] text-muted-foreground">{r.count}</span>
        </span>
      ))}
    </div>
  );
}

function ThreadCard({
  thread, expanded, toggling, onToggleExpand, onToggleStatus, onRequestDeleteThread, onRequestDeleteReply,
}: {
  thread: ConsoleCommentThread; expanded: boolean; toggling: boolean;
  onToggleExpand: (id: string) => void;
  onToggleStatus: (thread: ConsoleCommentThread) => void;
  onRequestDeleteThread: (thread: ConsoleCommentThread) => void;
  onRequestDeleteReply: (thread: ConsoleCommentThread, reply: ConsoleCommentReply) => void;
}) {
  const isResolved = thread.status === "resolved";
  return (
    <Card className="border-border/85 bg-card/85 transition-colors hover:border-border">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={isResolved ? "secondary" : "success"} className="text-[11px]">{isResolved ? "Resolved" : "Open"}</Badge>
              <code className="rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs text-foreground">{thread.route}</code>
              {thread.liveUrl && (
                <a
                  href={`${thread.liveUrl}#fl-comment=${encodeURIComponent(thread.id)}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                >
                  <span>Open page</span><ExternalLink className="size-3" />
                </a>
              )}
            </div>
            {thread.anchor.type === "text" && thread.anchor.quote && (
              <div className="flex items-start gap-2 rounded-lg border-l-2 border-primary/60 bg-muted/45 px-3 py-1.5 text-xs text-muted-foreground">
                <Quote className="mt-0.5 size-3.5 shrink-0 text-primary/80" />
                <span className="line-clamp-2 italic">&ldquo;{thread.anchor.quote}&rdquo;</span>
              </div>
            )}
            {thread.anchor.type === "point" && (
              <div className="inline-flex items-center gap-1.5 rounded-md border border-border/80 bg-muted/45 px-2.5 py-1 text-xs text-muted-foreground">
                <MapPin className="size-3 shrink-0 text-primary" />
                <span>Pinned on {thread.anchor.label || thread.anchor.selector || "page element"}</span>
              </div>
            )}
            <AuthorLine author={thread.author} timestamp={thread.createdAt} />
            <p className="text-sm whitespace-pre-wrap break-words text-foreground">{thread.body}</p>
            <ReactionPills reactions={thread.reactions} />
            {isResolved && thread.resolvedBy && (
              <p className="text-[11px] text-muted-foreground">
                Resolved by <span className="font-medium text-foreground">{thread.resolvedBy.name}</span>
                {thread.resolvedAt ? ` · ${formatRelativeTime(thread.resolvedAt)}` : ""}
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button type="button" size="xs" variant="outline" disabled={toggling} onClick={() => onToggleStatus(thread)}>
              {toggling ? <Loader2 className="size-3 animate-spin" /> : isResolved ? <RotateCcw className="size-3" /> : <CheckCircle2 className="size-3" />}
              <span>{isResolved ? "Reopen" : "Resolve"}</span>
            </Button>
            <Button type="button" size="xs" variant="destructive" aria-label={`Delete thread on ${thread.route}`} onClick={() => onRequestDeleteThread(thread)}>
              <Trash2 className="size-3" /><span>Delete</span>
            </Button>
          </div>
        </div>
        {thread.replyCount > 0 && (
          <div className="border-t border-border/70 pt-2.5">
            <button type="button" onClick={() => onToggleExpand(thread.id)} className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
              {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <span>{thread.replyCount} {thread.replyCount === 1 ? "reply" : "replies"}</span>
            </button>
            {expanded && (
              <div className="mt-2.5 space-y-2 border-l-2 border-border/80 pl-3.5">
                {thread.replies.map((reply) => (
                  <div key={reply.id} className="flex items-start justify-between gap-2 rounded-lg border border-border/65 bg-muted/30 px-3 py-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <AuthorLine author={reply.author} timestamp={reply.createdAt} />
                      <p className="text-xs whitespace-pre-wrap break-words text-foreground">{reply.body}</p>
                      <ReactionPills reactions={reply.reactions} />
                    </div>
                    <Button type="button" size="xs" variant="ghost" className="text-muted-foreground hover:text-rose-700 dark:hover:text-rose-200" aria-label={`Delete reply by ${reply.author.name}`} onClick={() => onRequestDeleteReply(thread, reply)}>
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export function CommentsPanel({ databaseId, sessionId }: CommentsPanelProps) {
  const [data, setData] = useState<CommentsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("open");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (opts?: { isRefresh?: boolean }) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (opts?.isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/comments`, {
        signal: controller.signal,
        headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
      });
      const body = await res.json().catch(() => ({}));
      if (controller.signal.aborted) return;
      if (!res.ok) {
        const parsed = consoleApiError(body, res.status);
        throw new Error(parsed.hint ? `${parsed.message} (${parsed.hint})` : parsed.message);
      }
      setData(body as CommentsResponse);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (!controller.signal.aborted) { setLoading(false); setRefreshing(false); }
    }
  }, [databaseId, sessionId]);

  useEffect(() => {
    setData(null);
    void load();
    return () => { abortRef.current?.abort(); abortRef.current = null; };
  }, [load]);

  const openCount = data?.openCount ?? 0, resolvedCount = data?.resolvedCount ?? 0, totalCount = data?.totalCount ?? 0;
  const threads = data?.threads ?? [], needle = searchQuery.trim().toLowerCase();

  const visibleThreads = useMemo(() => threads.filter((t) => {
    if (statusFilter !== "all" && t.status !== statusFilter) return false;
    if (!needle) return true;
    return (
      t.route.toLowerCase().includes(needle) || t.body.toLowerCase().includes(needle) ||
      t.author.name.toLowerCase().includes(needle) || (t.author.handle ?? "").toLowerCase().includes(needle) ||
      (t.anchor.quote ?? "").toLowerCase().includes(needle) || (t.anchor.label ?? "").toLowerCase().includes(needle) ||
      t.replies.some((r) => r.body.toLowerCase().includes(needle) || r.author.name.toLowerCase().includes(needle))
    );
  }), [threads, statusFilter, needle]);

  function toggleExpand(threadId: string) {
    setExpandedIds((prev) => { const next = new Set(prev); next.has(threadId) ? next.delete(threadId) : next.add(threadId); return next; });
  }

  async function handleToggleStatus(thread: ConsoleCommentThread) {
    const nextStatus = thread.status === "resolved" ? "open" : "resolved";
    setTogglingId(thread.id);
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/comments/${encodeURIComponent(thread.id)}`, {
        method: "PATCH",
        headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json" }),
        body: JSON.stringify({ status: nextStatus }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({ title: "Could not update comment", description: consoleApiError(body, res.status).message, type: "error" });
        return;
      }
      toastManager.add({ title: nextStatus === "resolved" ? "Comment thread resolved" : "Comment thread reopened", type: "success" });
      await load({ isRefresh: true });
    } catch (err) {
      toastManager.add({
        title: "Could not update comment",
        description: err instanceof Error ? err.message : "Request failed",
        type: "error",
      });
    } finally { setTogglingId(null); }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      const base = `/api/console/databases/${encodeURIComponent(databaseId)}/comments/${encodeURIComponent(deleteTarget.thread.id)}`;
      const url = deleteTarget.kind === "thread" ? base : `${base}/replies/${encodeURIComponent(deleteTarget.reply.id)}`;
      const res = await fetch(url, { method: "DELETE", headers: buildSessionHeaders(sessionId) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({ title: "Delete failed", description: consoleApiError(body, res.status).message, type: "error" });
        return;
      }
      setDeleteTarget(null);
      toastManager.add({ title: deleteTarget.kind === "thread" ? "Comment thread deleted" : "Reply deleted", type: "success" });
      await load({ isRefresh: true });
    } catch (err) {
      toastManager.add({
        title: "Delete failed",
        description: err instanceof Error ? err.message : "Request failed",
        type: "error",
      });
    } finally { setDeleting(false); }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <CardTitle className="flex flex-wrap items-center gap-2">
              <MessageSquare className="size-4 text-primary" /><span>Comments</span>
              {!loading && data && (<><Badge variant="success">{openCount} open</Badge><Badge variant="secondary">{resolvedCount} resolved</Badge></>)}
            </CardTitle>
            <CardDescription>
              Review, resolve, or remove comment threads and replies left across hosted pages in <code className="font-mono text-xs">flamingo:comments</code>.
            </CardDescription>
          </div>
          <Button type="button" size="sm" variant="outline" disabled={loading || refreshing} onClick={() => void load({ isRefresh: true })}>
            <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} /><span>Refresh</span>
          </Button>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-2.5 pt-0">
          <Tabs
            value={statusFilter}
            onValueChange={(value) => {
              if (value === "open" || value === "resolved" || value === "all") setStatusFilter(value);
            }}
            className="gap-0"
          >
            <TabsList aria-label="Filter comments by status" className="flex-wrap bg-card/70">
              {([["open", "Open", openCount], ["resolved", "Resolved", resolvedCount], ["all", "All", totalCount]] as const).map(([key, label, count]) => (
                <TabsTrigger key={key} value={key} className="px-2.5 py-1 text-xs">
                  <span>{label}</span>
                  <span className="rounded-full bg-muted px-1.5 font-mono text-[10px] text-muted-foreground">{count}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="relative w-full sm:w-80">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="Search by route, author, quote, or body…" className="h-8 pl-8 text-xs" />
          </div>
        </CardContent>
      </Card>

      {error && (
        <Alert variant="destructive">
          <div className="min-w-0 space-y-1"><p className="font-medium">Could not load comments</p><p className="text-xs opacity-90">{error}</p></div>
          <Button type="button" size="xs" variant="outline" onClick={() => void load({ isRefresh: true })}>Retry</Button>
        </Alert>
      )}

      {!loading && data?.truncated && (
        <Alert variant="default" className="text-xs text-muted-foreground">
          <span>Showing only the first batch of comment records. Older threads or replies may be omitted.</span>
        </Alert>
      )}

      {loading ? (
        <div className="space-y-2.5" aria-busy="true">
          {[0, 1, 2].map((i) => <div key={i} className="h-28 animate-pulse rounded-xl border border-border/70 bg-muted/50" />)}
        </div>
      ) : totalCount === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-start gap-2.5 py-6">
            <div className="flex items-center gap-2 text-sm font-semibold text-foreground"><MessageSquare className="size-4 text-primary" /><span>No comments yet</span></div>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Built-in Comments appear automatically on every hosted page in this database. Highlight text, drop a pin, or open the Comments drawer on any live page—threads stored in <code className="font-mono text-xs">flamingo:comments</code> will appear here for moderation.
            </p>
          </CardContent>
        </Card>
      ) : visibleThreads.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            No {statusFilter === "all" ? "" : `${statusFilter} `}comments match {needle ? <code className="font-mono text-xs">{searchQuery}</code> : "this filter"}.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {visibleThreads.map((thread) => (
            <ThreadCard
              key={thread.id} thread={thread} expanded={expandedIds.has(thread.id)} toggling={togglingId === thread.id}
              onToggleExpand={toggleExpand} onToggleStatus={(t) => void handleToggleStatus(t)}
              onRequestDeleteThread={(t) => setDeleteTarget({ kind: "thread", thread: t })}
              onRequestDeleteReply={(t, r) => setDeleteTarget({ kind: "reply", thread: t, reply: r })}
            />
          ))}
        </div>
      )}

      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open && !deleting) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{deleteTarget?.kind === "reply" ? "Delete comment reply?" : "Delete comment thread?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget?.kind === "reply"
                ? `This permanently deletes ${deleteTarget.reply.author.name}'s reply and any reactions on it.`
                : `This permanently deletes the comment thread on ${deleteTarget?.thread.route ?? "/"} along with all replies and reactions.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <Button type="button" variant="destructive" disabled={deleting} onClick={() => void handleConfirmDelete()}>
              {deleting && <Loader2 className="size-3.5 animate-spin" />}<span>Delete</span>
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
