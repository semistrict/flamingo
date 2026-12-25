import { useEffect, useRef, useState } from "react";
import { Loader2, Send } from "lucide-react";
import type { ConsoleCommentThread } from "@/api/console-comments-api.ts";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";
import { MentionTextarea, type MentionCandidate } from "../mention-textarea";
import { withCleanup } from "@/lib/pending.ts";

export function NewThreadDialog({
  databaseId,
  sessionId,
  open,
  mentionCandidates,
  onOpenChange,
  onCreated,
}: {
  databaseId: string;
  sessionId?: string | null;
  open: boolean;
  mentionCandidates: readonly MentionCandidate[];
  onOpenChange: (open: boolean) => void;
  onCreated: (thread: ConsoleCommentThread) => void;
}) {
  const [route, setRoute] = useState("/");
  const [quote, setQuote] = useState("");
  const [body, setBody] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const creatingThreadRef = useRef(false);

  useEffect(() => {
    setRoute("/");
    setQuote("");
    setBody("");
  }, [databaseId, sessionId]);

  async function handleSubmit() {
    const bodyText = body.trim();
    if (!bodyText || creatingThreadRef.current) return;
    creatingThreadRef.current = true;
    setSubmitting(true);
    await withCleanup(async () => {
      try {
        const routeText = route.trim() || "/";
        const quoteText = quote.trim();
        const res = await fetch(
          `/api/console/sites/${encodeURIComponent(databaseId)}/comments`,
          {
            method: "POST",
            headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json" }),
            body: JSON.stringify({
              route: routeText,
              body: bodyText,
              ...(quoteText ? { quote: quoteText } : {}),
            }),
          },
        );
        const resBody = await res.json().catch(() => ({}));
        if (!res.ok) {
          toastManager.add({
            title: "Could not start thread",
            description: consoleApiError(resBody, res.status).message,
            type: "error",
          });
          return;
        }
        const created = resBody as ConsoleCommentThread;
        setRoute("/");
        setQuote("");
        setBody("");
        onCreated(created);
      } catch (err) {
        toastManager.add({
          title: "Could not start thread",
          description: err instanceof Error ? err.message : "Request failed",
          type: "error",
        });
      }
    }, () => {
      creatingThreadRef.current = false;
      setSubmitting(false);
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="w-[min(94vw,540px)]">
        <DialogHeader>
          <DialogTitle>Start a new discussion thread</DialogTitle>
          <DialogDescription>
            Create an open comment thread in <code className="font-mono text-xs">flamingo:comments</code> anchored to a hosted page route.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => { e.preventDefault(); void handleSubmit(); }} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="new-comment-route" className="text-xs font-medium text-muted-foreground">Page route</label>
            <Input
              id="new-comment-route"
              value={route}
              onChange={(e) => setRoute(e.target.value)}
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
              onChange={(e) => setQuote(e.target.value)}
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
              onValueChange={setBody}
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
                  void handleSubmit();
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
