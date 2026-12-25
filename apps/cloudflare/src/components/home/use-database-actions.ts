import { useState, type Dispatch, type DragEvent, type SetStateAction } from "react";
import type { SiteFolder } from "@flamingo/protocol";
import type { ConsoleDatabaseItem } from "@/server/console-fns.ts";
import { toastManager } from "@/components/ui/toast";
import { buildSessionHeaders, formatApiError } from "@/components/home/home-helpers";
import { withCleanup } from "@/lib/pending.ts";

export function useDatabaseActions(params: {
  databases: ConsoleDatabaseItem[];
  setDatabases: Dispatch<SetStateAction<ConsoleDatabaseItem[]>>;
  folderById: Map<string, SiteFolder>;
  sessionId?: string | null;
  setReferenceNowMs: Dispatch<SetStateAction<number>>;
}) {
  const { databases, setDatabases, folderById, sessionId, setReferenceNowMs } = params;
  const sessionHeaders = buildSessionHeaders(sessionId);

  const [movingDbIds, setMovingDbIds] = useState<Set<string>>(() => new Set());
  const [starringDbIds, setStarringDbIds] = useState<Set<string>>(() => new Set());
  const [draggedDbId, setDraggedDbId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  async function handleMoveDatabase(db: ConsoleDatabaseItem, nextFolderId: string | null) {
    const normalized = nextFolderId || null;
    if ((db.folderId ?? null) === normalized || movingDbIds.has(db.id)) return;

    const previousFolderId = db.folderId;
    setMovingDbIds((prev) => new Set(prev).add(db.id));
    setDatabases((prev) =>
      prev.map((item) => (item.id === db.id ? { ...item, folderId: normalized } : item)),
    );

    await withCleanup(async () => {
      try {
        const res = await fetch(`/api/console/sites/${encodeURIComponent(db.id)}/folder`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ folderId: normalized }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setDatabases((prev) =>
            prev.map((item) => (item.id === db.id ? { ...item, folderId: previousFolderId } : item)),
          );
          toastManager.add({
            title: "Could not move site",
            description: formatApiError(data, res.status),
            type: "error",
          });
          return;
        }
        const destName = normalized ? (folderById.get(normalized)?.name ?? "folder") : "Unfiled";
        toastManager.add({
          title: `Moved "${db.name}" to ${destName}`,
          type: "success",
        });
      } catch (err) {
        setDatabases((prev) =>
          prev.map((item) => (item.id === db.id ? { ...item, folderId: previousFolderId } : item)),
        );
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Network error",
          type: "error",
        });
      }
    }, () => {
      setMovingDbIds((prev) => {
        const next = new Set(prev);
        next.delete(db.id);
        return next;
      });
    });
  }

  async function handleToggleStar(db: ConsoleDatabaseItem) {
    if (starringDbIds.has(db.id)) return;
    const nextStarred = !db.starred;
    const nowIso = new Date().toISOString();
    const prevStarred = db.starred;
    const prevStarredAt = db.starredAt;

    setStarringDbIds((prev) => new Set(prev).add(db.id));
    setDatabases((prev) =>
      prev.map((item) =>
        item.id === db.id
          ? { ...item, starred: nextStarred, starredAt: nextStarred ? nowIso : null }
          : item,
      ),
    );
    await withCleanup(async () => {
      try {
        const res = await fetch(`/api/console/sites/${encodeURIComponent(db.id)}/star`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ starred: nextStarred }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          setDatabases((prev) =>
            prev.map((item) =>
              item.id === db.id
                ? { ...item, starred: prevStarred, starredAt: prevStarredAt }
                : item,
            ),
          );
          toastManager.add({
            title: "Could not update star",
            description: formatApiError(data, res.status),
            type: "error",
          });
        }
      } catch (err) {
        setDatabases((prev) =>
          prev.map((item) =>
            item.id === db.id
              ? { ...item, starred: prevStarred, starredAt: prevStarredAt }
              : item,
          ),
        );
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Network error",
          type: "error",
        });
      }
    }, () => {
      setStarringDbIds((prev) => {
        const next = new Set(prev);
        next.delete(db.id);
        return next;
      });
    });
  }

  const handleToggleMute = async (databaseId: string, muted: boolean) => {
    const target = databases.find((item) => item.id === databaseId);
    const prevMuted = target?.muted ?? false;
    setDatabases((prev) =>
      prev.map((item) => (item.id === databaseId ? { ...item, muted } : item)),
    );
    try {
      const res = await fetch(`/api/console/sites/${encodeURIComponent(databaseId)}/mute`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buildSessionHeaders(sessionId) },
        body: JSON.stringify({ muted }),
      });
      if (!res.ok) {
        setDatabases((prev) =>
          prev.map((item) => (item.id === databaseId ? { ...item, muted: prevMuted } : item)),
        );
        toastManager.add({ title: "Could not update mute setting", type: "error" });
        return;
      }
      toastManager.add({
        title: muted
          ? `Muted inbox alerts for "${target?.name ?? databaseId}"`
          : `Unmuted inbox alerts for "${target?.name ?? databaseId}"`,
        type: "success",
      });
    } catch {
      setDatabases((prev) =>
        prev.map((item) => (item.id === databaseId ? { ...item, muted: prevMuted } : item)),
      );
    }
  };

  function handleRecordSiteOpen(db: ConsoleDatabaseItem) {
    const nowIso = new Date().toISOString();
    setReferenceNowMs(Date.now());
    setDatabases((prev) =>
      prev.map((item) =>
        item.id === db.id
          ? {
              ...item,
              lastOpenedAt: nowIso,
              lastOpenedSurface: "site",
              openCount: item.openCount + 1,
            }
          : item,
      ),
    );
    void fetch(`/api/console/sites/${encodeURIComponent(db.id)}/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sessionHeaders },
      body: JSON.stringify({ surface: "site" }),
      keepalive: true,
    }).catch(() => {});
  }

  function handleCardDragStart(e: DragEvent, dbId: string) {
    e.dataTransfer.setData("text/plain", dbId);
    e.dataTransfer.effectAllowed = "move";
    setDraggedDbId(dbId);
  }

  function handleCardDragEnd() {
    setDraggedDbId(null);
    setDropTarget(null);
  }

  function handleTargetDragOver(e: DragEvent, targetKey: string) {
    if (!draggedDbId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dropTarget !== targetKey) setDropTarget(targetKey);
  }

  function handleTargetDrop(e: DragEvent, targetFolderId: string | null) {
    e.preventDefault();
    const dbId = draggedDbId ?? e.dataTransfer.getData("text/plain");
    setDraggedDbId(null);
    setDropTarget(null);
    if (!dbId) return;
    const db = databases.find((item) => item.id === dbId);
    if (db) {
      void handleMoveDatabase(db, targetFolderId);
    }
  }

  return {
    movingDbIds,
    starringDbIds,
    draggedDbId,
    dropTarget,
    setDropTarget,
    handleMoveDatabase,
    handleToggleStar,
    handleToggleMute,
    handleRecordSiteOpen,
    handleCardDragStart,
    handleCardDragEnd,
    handleTargetDragOver,
    handleTargetDrop,
  };
}
