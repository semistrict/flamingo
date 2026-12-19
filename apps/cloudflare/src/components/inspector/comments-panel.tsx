import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, MessageSquare, Plus, Search } from "lucide-react";
import type { ConsoleCommentThread } from "@/api/console-comments-api.ts";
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
import { NewThreadDialog } from "./comments/new-thread-dialog";
import { ThreadCard } from "./comments/thread-card";
import { useComments } from "./comments/use-comments";

export interface CommentsPanelProps {
  databaseId: string;
  sessionId?: string | null;
  liveVersion?: number;
  onOpenCountChange?: (count: number) => void;
}

type StatusFilter = "open" | "resolved" | "all";

export function CommentsPanel({ databaseId, sessionId, liveVersion, onOpenCountChange }: CommentsPanelProps) {
  const {
    data,
    loading,
    error,
    replyDrafts,
    submittingIds,
    togglingId,
    deleteTarget,
    setDeleteTarget,
    deleting,
    mentionCandidates,
    load,
    handleDraftChange,
    registerCreatedThread,
    handleSubmitReply,
    handleToggleStatus,
    handleConfirmDelete,
  } = useComments({ databaseId, sessionId, onOpenCountChange });

  const lastLiveVersionRef = useRef(liveVersion ?? 0);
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

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("open");
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [replyFocus, setReplyFocus] = useState<{ threadId: string; tick: number }>({ threadId: "", tick: 0 });
  const [composerOpen, setComposerOpen] = useState(false);

  useEffect(() => {
    setExpandedIds(new Set());
    setComposerOpen(false);
  }, [databaseId, sessionId]);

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

  const handleThreadCreated = useCallback(
    (created: ConsoleCommentThread) => {
      setComposerOpen(false);
      if (statusFilter === "resolved") setStatusFilter("open");
      registerCreatedThread(created);
    },
    [registerCreatedThread, statusFilter],
  );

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
        databaseId={databaseId}
        sessionId={sessionId}
        open={composerOpen}
        mentionCandidates={mentionCandidates}
        onOpenChange={setComposerOpen}
        onCreated={handleThreadCreated}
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
