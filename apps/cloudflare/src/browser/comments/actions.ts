import type { RpcStub } from "capnweb";
import type {
  CommentsDatabaseRpcApi,
  PageAnchor,
  RecordEnvelope,
} from "@flamingo/protocol";
import { extractMentions } from "./format.ts";
import type { CommentsStore } from "./store.ts";

const SAFE_COMMENT_ROUTE_RE = /^\/[A-Za-z0-9._~/-]*$/;
const DEEP_LINK_HASH_PREFIX = "#fl-comment=";
const VALID_THREAD_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;

export function readDeepLinkedThreadId(): string | null {
  const rawHash = location.hash || "";
  if (!rawHash.startsWith(DEEP_LINK_HASH_PREFIX)) return null;
  const encoded = rawHash.slice(DEEP_LINK_HASH_PREFIX.length);
  if (!encoded) return null;
  try {
    const decoded = decodeURIComponent(encoded).trim();
    return VALID_THREAD_ID_RE.test(decoded) && decoded !== "." && decoded !== ".." ? decoded : null;
  } catch {
    return null;
  }
}

export function clearDeepLinkHash(): void {
  if (/^#fl-comment=/i.test(location.hash)) {
    history.replaceState(history.state, "", location.pathname + location.search);
  }
}

export function isSafeCommentRoute(route: string): boolean {
  return SAFE_COMMENT_ROUTE_RE.test(route) && !route.includes("..") && !route.includes("//");
}

export function normalizeCommentRoute(route: string): string {
  const trimmed = route.trim();
  if (!trimmed) return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const stripped = withLeading.length > 1 ? withLeading.replace(/\/+$/, "") || "/" : "/";
  return stripped === "/index.html" ? "/" : stripped;
}

export function currentRouteFromLocation(siteBase: string): string {
  const pathname = location.pathname || "/";
  if (pathname.startsWith(siteBase)) {
    const rest = pathname.slice(siteBase.length);
    return rest.startsWith("/") ? rest : `/${rest}`;
  }
  return "/";
}

export function resolveDeepLink(
  threadId: string,
  threadsById: Map<string, RecordEnvelope>,
  activeRoute: string,
  snapshotLoaded: boolean,
): { action: "wait" } | { action: "clear" } | { action: "open"; thread: RecordEnvelope } {
  const thread = threadsById.get(threadId);
  if (!thread) return snapshotLoaded ? { action: "clear" } : { action: "wait" };
  const threadRoute = normalizeCommentRoute(typeof thread.data.route === "string" ? thread.data.route : "/");
  if (threadRoute !== activeRoute) return snapshotLoaded ? { action: "clear" } : { action: "wait" };
  return { action: "open", thread };
}

export function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    // plain error message
  }
  return raw;
}

export interface CommentsActions {
  createThread(anchor: PageAnchor, body: string): Promise<RecordEnvelope>;
  submitReply(threadId: string, body: string): Promise<void>;
  toggleResolve(thread: RecordEnvelope): Promise<void>;
  toggleReaction(targetPath: string, emoji: string): Promise<void>;
  saveEdit(path: string, body: string): Promise<void>;
  deleteItem(rec: RecordEnvelope): Promise<void>;
}

export function createCommentsActions(deps: {
  ns: string;
  commentsDb: () => RpcStub<CommentsDatabaseRpcApi>;
  store: CommentsStore;
  getActiveRoute: () => string;
  getViewerUid: () => string;
  onChanged: () => void;
  showToast: (message: string) => void;
}): CommentsActions {
  const { ns, commentsDb, store, getActiveRoute, getViewerUid, onChanged, showToast } = deps;

  async function createThread(anchor: PageAnchor, body: string): Promise<RecordEnvelope> {
    const created = await commentsDb().create(ns, {
      route: getActiveRoute(),
      status: "open",
      anchor,
      body,
      mentions: extractMentions(body),
      author: { $actor: "caller" },
      resolvedBy: null,
      resolvedAt: null,
    });
    store.ingestRecord(created);
    return created;
  }

  async function submitReply(threadId: string, body: string): Promise<void> {
    try {
      const created = await commentsDb().create(`${ns}/${threadId}/replies`, {
        body,
        mentions: extractMentions(body),
        author: { $actor: "caller" },
      });
      store.ingestRecord(created);
      onChanged();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  async function toggleResolve(thread: RecordEnvelope): Promise<void> {
    const nextStatus = (thread.data.status || "open") === "resolved" ? "open" : "resolved";
    try {
      const updated = await commentsDb().update(thread.path, {
        status: nextStatus,
        resolvedBy: nextStatus === "resolved" ? { $actor: "caller" } : null,
        resolvedAt: nextStatus === "resolved" ? { $serverTimestamp: true } : null,
      });
      store.ingestRecord(updated);
      onChanged();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  async function toggleReaction(targetPath: string, emoji: string): Promise<void> {
    const uid = getViewerUid();
    if (!uid) {
      showToast("Sign in to react to comments.");
      return;
    }
    const cleanEmoji = emoji.trim().slice(0, 32);
    if (!cleanEmoji) return;
    const currentList = [...(store.reactionsByTarget.get(targetPath)?.get(uid) ?? [])];
    const idx = currentList.indexOf(cleanEmoji);
    if (idx >= 0) currentList.splice(idx, 1);
    else currentList.push(cleanEmoji);

    const reactionCol = `${targetPath}/reactions`;
    const reactionDocPath = `${reactionCol}/${uid}`;
    try {
      if (currentList.length === 0) {
        await commentsDb().delete(reactionDocPath).catch(() => {});
        store.reactionsByTarget.get(targetPath)?.delete(uid);
      } else {
        const existing = store.reactionsByTarget.get(targetPath)?.has(uid);
        if (existing) {
          const updated = await commentsDb().update(reactionDocPath, { emojis: currentList });
          store.ingestRecord(updated);
        } else {
          try {
            const created = await commentsDb().create(reactionCol, { emojis: currentList }, { id: uid });
            store.ingestRecord(created);
          } catch {
            const updated = await commentsDb().update(reactionDocPath, { emojis: currentList });
            store.ingestRecord(updated);
          }
        }
      }
      onChanged();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  async function saveEdit(path: string, body: string): Promise<void> {
    try {
      const updated = await commentsDb().update(path, { body, mentions: extractMentions(body) });
      store.ingestRecord(updated);
      onChanged();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  async function deleteItem(rec: RecordEnvelope): Promise<void> {
    try {
      await commentsDb().delete(rec.path);
      store.removeRecord(rec);
      onChanged();
    } catch (err) {
      showToast(formatError(err));
    }
  }

  return {
    createThread,
    submitReply,
    toggleResolve,
    toggleReaction,
    saveEdit,
    deleteItem,
  };
}
