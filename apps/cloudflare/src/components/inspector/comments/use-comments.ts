import { useEffect, useRef, useState } from "react";
import { useLatest } from "@flamingo/react/use-latest";
import type {
  ConsoleCommentReply,
  ConsoleCommentThread,
  ConsoleDatabaseCommentsResponse,
} from "@/api/console-comments-api.ts";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError } from "@/lib/api-error.ts";
import { buildSessionHeaders } from "@/lib/session-headers.ts";
import { buildMentionCandidates, type MentionCandidate } from "../mention-textarea";
import { whilePending, withCleanup } from "@/lib/pending.ts";

export type CommentsResponse = ConsoleDatabaseCommentsResponse & { truncated?: boolean };

export type DeleteTarget =
  | { kind: "thread"; thread: ConsoleCommentThread }
  | { kind: "reply"; thread: ConsoleCommentThread; reply: ConsoleCommentReply };

function toastError(title: string, err: unknown) {
  toastManager.add({
    title,
    description: err instanceof Error ? err.message : "Request failed",
    type: "error",
  });
}

function appendReply(
  threads: readonly ConsoleCommentThread[],
  threadId: string,
  reply: ConsoleCommentReply,
): ConsoleCommentThread[] {
  return threads
    .map((t) =>
      t.id === threadId
        ? { ...t, replyCount: t.replyCount + 1, replies: [...t.replies, reply], updatedAt: reply.createdAt }
        : t,
    )
    .sort(
      (a, b) =>
        (b.replies.at(-1)?.createdAt ?? b.updatedAt).localeCompare(a.replies.at(-1)?.createdAt ?? a.updatedAt) ||
        b.createdAt.localeCompare(a.createdAt),
    );
}

export function useComments({
  databaseId,
  sessionId,
  onOpenCountChange,
}: {
  databaseId: string;
  sessionId?: string | null;
  onOpenCountChange?: (count: number) => void;
}) {
  const [data, setData] = useState<CommentsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [submittingIds, setSubmittingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [mentionCandidates, setMentionCandidates] = useState<MentionCandidate[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef<Set<string>>(new Set());
  const onOpenCountChangeRef = useLatest(onOpenCountChange);

  const load = async (opts?: { isRefresh?: boolean }) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (opts?.isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    await withCleanup(async () => {
      try {
        const res = await fetch(`/api/console/sites/${encodeURIComponent(databaseId)}/comments`, {
          signal: controller.signal,
          headers: buildSessionHeaders(sessionId, { Accept: "application/json" }),
        });
        const body = await res.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        if (!res.ok) {
          const parsed = consoleApiError(body, res.status);
          setError(parsed.hint ? `${parsed.message} (${parsed.hint})` : parsed.message);
          return;
        }
        const next = body as CommentsResponse;
        setData(next);
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      }
    }, () => {
      if (abortRef.current === controller) abortRef.current = null;
      if (!controller.signal.aborted) { setLoading(false); setRefreshing(false); }
    });
  };

  useEffect(() => {
    setData(null);
    setReplyDrafts({});
    void load();
    return () => { abortRef.current?.abort(); abortRef.current = null; };
  }, [load]);

  useEffect(() => {
    const controller = new AbortController();
    setMentionCandidates([]);
    void (async () => {
      try {
        const res = await fetch(`/api/console/sites/${encodeURIComponent(databaseId)}/roles`, {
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

  const handleDraftChange = (id: string, value: string) => setReplyDrafts((prev) => ({ ...prev, [id]: value }));

  const registerCreatedThread = (created: ConsoleCommentThread) => {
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
  };

  async function handleSubmitReply(thread: ConsoleCommentThread) {
    const bodyText = (replyDrafts[thread.id] ?? "").trim();
    if (!bodyText || submittingRef.current.has(thread.id)) return;
    submittingRef.current.add(thread.id);
    setSubmittingIds((prev) => new Set(prev).add(thread.id));
    await withCleanup(async () => {
      try {
        const res = await fetch(
          `/api/console/sites/${encodeURIComponent(databaseId)}/comments/${encodeURIComponent(thread.id)}/replies`,
          {
            method: "POST",
            headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json" }),
            body: JSON.stringify({ body: bodyText }),
          },
        );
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
    }, () => {
      submittingRef.current.delete(thread.id);
      setSubmittingIds((prev) => { const next = new Set(prev); next.delete(thread.id); return next; });
    });
  }

  async function handleToggleStatus(thread: ConsoleCommentThread) {
    const nextStatus = thread.status === "resolved" ? "open" : "resolved";
    setTogglingId(thread.id);
    await withCleanup(async () => {
      try {
        const res = await fetch(
          `/api/console/sites/${encodeURIComponent(databaseId)}/comments/${encodeURIComponent(thread.id)}`,
          {
            method: "PATCH",
            headers: buildSessionHeaders(sessionId, { "Content-Type": "application/json" }),
            body: JSON.stringify({ status: nextStatus }),
          },
        );
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          toastManager.add({ title: "Could not update comment", description: consoleApiError(body, res.status).message, type: "error" });
          return;
        }
        toastManager.add({ title: nextStatus === "resolved" ? "Comment thread resolved" : "Comment thread reopened", type: "success" });
        await load({ isRefresh: true });
      } catch (err) { toastError("Could not update comment", err); }
    }, () => { setTogglingId(null); });
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    await whilePending(setDeleting, async () => {
      try {
        const base = `/api/console/sites/${encodeURIComponent(databaseId)}/comments/${encodeURIComponent(deleteTarget.thread.id)}`;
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
    });
  }

  return {
    data,
    loading,
    refreshing,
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
  };
}
