import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, Loader2, MapPin,
  MessageSquare, Plus, Quote, RefreshCw, Reply, RotateCcw, Search, Send, Trash2,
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
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";
import {
  buildMentionCandidates,
  MentionTextarea,
  type MentionCandidate,
} from "./mention-textarea";

export interface CommentsPanelProps {
  databaseId: string;
  sessionId?: string | null;
  onOpenCountChange?: (count: number) => void;
}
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

function toastError(title: string, err: unknown) {
  toastManager.add({ title, description: err instanceof Error ? err.message : "Request failed", type: "error" });
}

function appendReply(threads: readonly ConsoleCommentThread[], threadId: string, reply: ConsoleCommentReply): ConsoleCommentThread[] {
  return threads
    .map((t) => (t.id === threadId ? { ...t, replyCount: t.replyCount + 1, replies: [...t.replies, reply], updatedAt: reply.createdAt } : t))
    .sort((a, b) => (b.replies.at(-1)?.createdAt ?? b.updatedAt).localeCompare(a.replies.at(-1)?.createdAt ?? a.updatedAt) || b.createdAt.localeCompare(a.createdAt));
}

function ThreadCard({
  thread, expanded, toggling, draft, submitting, focusTick, mentionCandidates,
  onToggleExpand, onReplyClick, onDraftChange, onSubmitReply,
  onToggleStatus, onRequestDeleteThread, onRequestDeleteReply,
}: {
  thread: ConsoleCommentThread; expanded: boolean; toggling: boolean; draft: string; submitting: boolean; focusTick: number;
  mentionCandidates: readonly MentionCandidate[];
  onToggleExpand: (id: string) => void; onReplyClick: (id: string) => void; onDraftChange: (id: string, value: string) => void;
  onSubmitReply: (thread: ConsoleCommentThread) => void; onToggleStatus: (thread: ConsoleCommentThread) => void;
  onRequestDeleteThread: (thread: ConsoleCommentThread) => void; onRequestDeleteReply: (thread: ConsoleCommentThread, reply: ConsoleCommentReply) => void;
}) {
  const isResolved = thread.status === "resolved";
  const replyInputRef = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => { if (expanded && focusTick > 0) replyInputRef.current?.focus(); }, [expanded, focusTick]);

  return (
    <Card className="border-border/85 bg-card/85 transition-colors hover:border-border">
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={isResolved ? "secondary" : "success"} className="text-[11px]">{isResolved ? "Resolved" : "Open"}</Badge>
              <code className="rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs text-foreground">{thread.route}</code>
              {thread.liveUrl && (
                <a href={`${thread.liveUrl}#fl-comment=${encodeURIComponent(thread.id)}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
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
            <Button type="button" size="xs" variant="outline" onClick={() => onReplyClick(thread.id)}>
              <Reply className="size-3" /><span>Reply</span>
            </Button>
            <Button type="button" size="xs" variant="outline" disabled={toggling} onClick={() => onToggleStatus(thread)}>
              {toggling ? <Loader2 className="size-3 animate-spin" /> : isResolved ? <RotateCcw className="size-3" /> : <CheckCircle2 className="size-3" />}
              <span>{isResolved ? "Reopen" : "Resolve"}</span>
            </Button>
            <Button type="button" size="xs" variant="destructive" aria-label={`Delete thread on ${thread.route}`} onClick={() => onRequestDeleteThread(thread)}>
              <Trash2 className="size-3" /><span>Delete</span>
            </Button>
          </div>
        </div>
        {(thread.replyCount > 0 || expanded) && (
          <div className="border-t border-border/70 pt-2.5">
            <button type="button" onClick={() => onToggleExpand(thread.id)} className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
              {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <span>{thread.replyCount > 0 ? `${thread.replyCount} ${thread.replyCount === 1 ? "reply" : "replies"}` : "Reply"}</span>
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
                <form onSubmit={(e) => { e.preventDefault(); onSubmitReply(thread); }} className="space-y-2 rounded-lg border border-border/75 bg-muted/25 p-2.5">
                  <MentionTextarea
                    ref={replyInputRef} value={draft} onValueChange={(next) => onDraftChange(thread.id, next)}
                    candidates={mentionCandidates} disabled={submitting} rows={2} maxLength={10_000}
                    placeholder="Reply to this thread… (@mention teammates)"
                    aria-label={`Reply to comment on ${thread.route}`}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && draft.trim() && !submitting) { e.preventDefault(); onSubmitReply(thread); }
                    }}
                    className="min-h-16 resize-y bg-background/95 font-sans text-xs"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-muted-foreground">Press ⌘/Ctrl+Enter to send</span>
                    <Button type="submit" size="xs" disabled={submitting || !draft.trim()}>
                      {submitting ? <Loader2 className="size-3 animate-spin" /> : <Send className="size-3" />}<span>Reply</span>
                    </Button>
                  </div>
                </form>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function NewThreadDialog({
  open, route, quote, body, submitting, mentionCandidates,
  onOpenChange, onRouteChange, onQuoteChange, onBodyChange, onSubmit,
}: {
  open: boolean; route: string; quote: string; body: string; submitting: boolean;
  mentionCandidates: readonly MentionCandidate[];
  onOpenChange: (open: boolean) => void; onRouteChange: (value: string) => void;
  onQuoteChange: (value: string) => void; onBodyChange: (value: string) => void;
  onSubmit: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="w-[min(94vw,540px)]">
        <DialogHeader>
          <DialogTitle>Start a new discussion thread</DialogTitle>
          <DialogDescription>
            Create an open comment thread in <code className="font-mono text-xs">flamingo:comments</code> anchored to a hosted page route.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); onSubmit(); }} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="new-comment-route" className="text-xs font-medium text-muted-foreground">Page route</label>
            <Input
              id="new-comment-route"
              value={route}
              onChange={(e) => onRouteChange(e.target.value)}
              disabled={submitting}
              maxLength={2_048}
              placeholder="/"
              className="font-mono text-xs"
            />
            <p className="text-[11px] text-muted-foreground">Defaults to <code className="font-mono">/</code> if left blank.</p>
          </div>
          <div className="space-y-1">
            <label htmlFor="new-comment-quote" className="text-xs font-medium text-muted-foreground">Quoted text (optional)</label>
            <Input
              id="new-comment-quote"
              value={quote}
              onChange={(e) => onQuoteChange(e.target.value)}
              disabled={submitting}
              maxLength={2_000}
              placeholder="Optional text snippet to attach a text anchor…"
              className="text-xs"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="new-comment-body" className="text-xs font-medium text-muted-foreground">Comment</label>
            <MentionTextarea
              id="new-comment-body"
              value={body}
              onValueChange={onBodyChange}
              candidates={mentionCandidates}
              popoverPlacement="top"
              disabled={submitting}
              rows={4}
              maxLength={10_000}
              required
              placeholder="Write your comment… (@mention teammates)"
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && body.trim() && !submitting) {
                  e.preventDefault();
                  onSubmit();
                }
              }}
              className="min-h-24 resize-y bg-background/95 font-sans text-xs"
            />
            <p className="text-[11px] text-muted-foreground">Press ⌘/Ctrl+Enter to post</p>
          </div>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={submitting} />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={submitting || !body.trim()}>
              {submitting ? <Loader2 className="size-3.5 animate-spin" /> : <Send className="size-3.5" />}
              <span>{submitting ? "Posting…" : "Post thread"}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CommentsPanel({ databaseId, sessionId, onOpenCountChange }: CommentsPanelProps) {
  const [data, setData] = useState<CommentsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("open");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [submittingIds, setSubmittingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [replyFocus, setReplyFocus] = useState<{ threadId: string; tick: number }>({ threadId: "", tick: 0 });
  const [composerOpen, setComposerOpen] = useState(false);
  const [newRoute, setNewRoute] = useState("/");
  const [newQuote, setNewQuote] = useState("");
  const [newBody, setNewBody] = useState("");
  const [creatingThread, setCreatingThread] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [mentionCandidates, setMentionCandidates] = useState<MentionCandidate[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef<Set<string>>(new Set());
  const creatingThreadRef = useRef(false);
  const onOpenCountChangeRef = useRef(onOpenCountChange);
  onOpenCountChangeRef.current = onOpenCountChange;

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
      const next = body as CommentsResponse;
      setData(next);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      if (!controller.signal.aborted) { setLoading(false); setRefreshing(false); }
    }
  }, [databaseId, sessionId]);

  useEffect(() => {
    setData(null);
    setReplyDrafts({});
    setExpandedIds(new Set());
    setComposerOpen(false);
    setNewRoute("/");
    setNewQuote("");
    setNewBody("");
    void load();
    return () => { abortRef.current?.abort(); abortRef.current = null; };
  }, [load]);

  useEffect(() => {
    const controller = new AbortController();
    setMentionCandidates([]);
    void (async () => {
      try {
        const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/roles`, {
          signal: controller.signal,
          headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
        });
        if (!res.ok || controller.signal.aborted) return;
        const body = (await res.json().catch(() => null)) as {
          grants?: Array<{
            principalId?: unknown;
            principalType?: unknown;
            roles?: unknown;
          }>;
          members?: Array<{
            userId?: unknown;
            displayName?: unknown;
            email?: unknown;
            status?: unknown;
          }>;
        } | null;
        if (controller.signal.aborted || !Array.isArray(body?.members) || !Array.isArray(body?.grants)) return;
        const grantedUserIds = new Set<string>();
        for (const grant of body.grants) {
          if (
            grant.principalType === "user" &&
            typeof grant.principalId === "string" &&
            grant.principalId &&
            (!Array.isArray(grant.roles) || grant.roles.length > 0)
          ) {
            grantedUserIds.add(grant.principalId);
          }
        }
        const activeStakeholders: Array<{
          userId: string;
          displayName: string | null;
          email: string | null;
        }> = [];
        for (const member of body.members) {
          const userId = typeof member.userId === "string" ? member.userId : "";
          if (!userId || !grantedUserIds.has(userId)) continue;
          const isActive = !member.status || member.status === "active";
          if (!isActive) continue;
          const displayName = typeof member.displayName === "string" ? member.displayName : null;
          const email = typeof member.email === "string" ? member.email : null;
          activeStakeholders.push({ userId, displayName, email });
        }
        setMentionCandidates(buildMentionCandidates(activeStakeholders));
      } catch {
        // Non-fatal: mention autocomplete degrades silently to an empty list.
      }
    })();
    return () => { controller.abort(); };
  }, [databaseId, sessionId]);

  const reportedOpenCount = data && !data.truncated ? data.openCount : null;
  useEffect(() => {
    if (reportedOpenCount === null) return;
    onOpenCountChangeRef.current?.(reportedOpenCount);
  }, [reportedOpenCount]);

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

  const toggleExpand = (id: string) => setExpandedIds((prev) => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next; });
  const handleReplyClick = (id: string) => {
    setExpandedIds((prev) => new Set(prev).add(id));
    setReplyFocus((prev) => ({ threadId: id, tick: prev.tick + 1 }));
  };
  const handleDraftChange = (id: string, value: string) => setReplyDrafts((prev) => ({ ...prev, [id]: value }));

  async function handleCreateThread() {
    const bodyText = newBody.trim();
    if (!bodyText || creatingThreadRef.current) return;
    creatingThreadRef.current = true;
    setCreatingThread(true);
    try {
      const routeText = newRoute.trim() || "/";
      const quoteText = newQuote.trim();
      const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/comments`, {
        method: "POST",
        headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          route: routeText,
          body: bodyText,
          ...(quoteText ? { quote: quoteText } : {}),
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({
          title: "Could not start thread",
          description: consoleApiError(body, res.status).message,
          type: "error",
        });
        return;
      }
      const created = body as ConsoleCommentThread;
      setComposerOpen(false);
      setNewRoute("/");
      setNewQuote("");
      setNewBody("");
      if (statusFilter === "resolved") setStatusFilter("open");
      setData((prev) =>
        prev
          ? {
              ...prev,
              openCount: prev.openCount + 1,
              totalCount: prev.totalCount + 1,
              threads: [created, ...prev.threads],
            }
          : prev,
      );
      toastManager.add({ title: "Discussion thread started", type: "success" });
      void load({ isRefresh: true });
    } catch (err) { toastError("Could not start thread", err); }
    finally {
      creatingThreadRef.current = false;
      setCreatingThread(false);
    }
  }

  async function handleSubmitReply(thread: ConsoleCommentThread) {
    const bodyText = (replyDrafts[thread.id] ?? "").trim();
    if (!bodyText || submittingRef.current.has(thread.id)) return;
    submittingRef.current.add(thread.id);
    setSubmittingIds((prev) => new Set(prev).add(thread.id));
    try {
      const res = await fetch(`/api/console/databases/${encodeURIComponent(databaseId)}/comments/${encodeURIComponent(thread.id)}/replies`, {
        method: "POST",
        headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json" }),
        body: JSON.stringify({ body: bodyText }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({ title: "Could not post reply", description: consoleApiError(body, res.status).message, type: "error" });
        return;
      }
      const created = body as ConsoleCommentReply;
      setReplyDrafts((prev) => { const next = { ...prev }; delete next[thread.id]; return next; });
      setData((prev) => (prev ? { ...prev, threads: appendReply(prev.threads, thread.id, created) } : prev));
      toastManager.add({ title: "Reply posted", type: "success" });
      void load({ isRefresh: true });
    } catch (err) { toastError("Could not post reply", err); }
    finally {
      submittingRef.current.delete(thread.id);
      setSubmittingIds((prev) => { const next = new Set(prev); next.delete(thread.id); return next; });
    }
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
    } catch (err) { toastError("Could not update comment", err); }
    finally { setTogglingId(null); }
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
    } catch (err) { toastError("Delete failed", err); }
    finally { setDeleting(false); }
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
              Review, reply to, resolve, or remove comment threads left across hosted pages in <code className="font-mono text-xs">flamingo:comments</code>.
            </CardDescription>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" size="sm" onClick={() => setComposerOpen(true)}>
              <Plus className="size-3.5" /><span>New thread</span>
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={loading || refreshing} onClick={() => void load({ isRefresh: true })}>
              <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} /><span>Refresh</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-2.5 pt-0">
          <Tabs value={statusFilter} onValueChange={(v) => { if (v === "open" || v === "resolved" || v === "all") setStatusFilter(v); }} className="gap-0">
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
              draft={replyDrafts[thread.id] ?? ""} submitting={submittingIds.has(thread.id)}
              focusTick={replyFocus.threadId === thread.id ? replyFocus.tick : 0}
              mentionCandidates={mentionCandidates}
              onToggleExpand={toggleExpand} onReplyClick={handleReplyClick} onDraftChange={handleDraftChange}
              onSubmitReply={(t) => void handleSubmitReply(t)} onToggleStatus={(t) => void handleToggleStatus(t)}
              onRequestDeleteThread={(t) => setDeleteTarget({ kind: "thread", thread: t })}
              onRequestDeleteReply={(t, r) => setDeleteTarget({ kind: "reply", thread: t, reply: r })}
            />
          ))}
        </div>
      )}

      <NewThreadDialog
        open={composerOpen}
        route={newRoute}
        quote={newQuote}
        body={newBody}
        submitting={creatingThread}
        mentionCandidates={mentionCandidates}
        onOpenChange={setComposerOpen}
        onRouteChange={setNewRoute}
        onQuoteChange={setNewQuote}
        onBodyChange={setNewBody}
        onSubmit={() => void handleCreateThread()}
      />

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
