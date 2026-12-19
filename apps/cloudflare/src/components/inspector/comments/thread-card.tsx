import { useEffect, useRef } from "react";
import {
  Bot, CheckCircle2, ChevronDown, ChevronRight, ExternalLink, Loader2, MapPin,
  Quote, Reply, RotateCcw, Send, Trash2,
} from "lucide-react";
import type {
  ConsoleCommentAuthor, ConsoleCommentReaction, ConsoleCommentReply,
  ConsoleCommentThread,
} from "@/api/console-comments-api.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { MentionTextarea, type MentionCandidate } from "../mention-textarea";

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

export function ThreadCard({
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
