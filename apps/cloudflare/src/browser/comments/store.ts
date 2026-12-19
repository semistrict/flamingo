import {
  slugifyMentionHandle,
  type DatabaseAgentInfo,
  type PresenceViewer,
  type RecordEnvelope,
} from "@flamingo/protocol";
import type { MentionCandidate } from "./composer.ts";
import type { CommentAuthorData } from "./format.ts";

export interface CommentsStore {
  readonly threadsById: Map<string, RecordEnvelope>;
  readonly repliesByThread: Map<string, Map<string, RecordEnvelope>>;
  readonly reactionsByTarget: Map<string, Map<string, string[]>>;
  readonly detachedIds: Set<string>;
  ingestRecord(rec: RecordEnvelope): void;
  removeRecord(rec: RecordEnvelope): void;
  clearRecords(): void;
  getAllRecords(): RecordEnvelope[];
  getReplies(threadId: string): RecordEnvelope[];
  aggregatedReactionsFor(targetPath: string): Array<{ emoji: string; users: string[] }>;
  isKnownAgentHandle(handle: string): boolean;
  threadMentionsAgent(thread: RecordEnvelope): boolean;
  getMentionCandidates(): MentionCandidate[];
  setDbAgents(actors: DatabaseAgentInfo[]): void;
  setPresenceViewers(viewers: PresenceViewer[]): void;
  setDetachedIds(ids: string[]): void;
}

export function createCommentsStore(
  ns: string,
  onThreadRemoved?: (threadId: string) => void,
): CommentsStore {
  let dbAgents: DatabaseAgentInfo[] = [];
  let presenceViewers: PresenceViewer[] = [];

  const threadsById = new Map<string, RecordEnvelope>();
  const repliesByThread = new Map<string, Map<string, RecordEnvelope>>();
  const reactionsByTarget = new Map<string, Map<string, string[]>>();
  const detachedIds = new Set<string>();

  const threadReactionRe = new RegExp(`^${ns}/([^/]+)/reactions$`);
  const replyRe = new RegExp(`^${ns}/([^/]+)/replies$`);
  const replyReactionRe = new RegExp(`^${ns}/([^/]+)/replies/([^/]+)/reactions$`);

  function setUserReaction(targetPath: string, uid: string, emojisRaw: unknown): void {
    const emojis = Array.isArray(emojisRaw)
      ? emojisRaw.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : [];
    let map = reactionsByTarget.get(targetPath);
    if (!map) {
      map = new Map();
      reactionsByTarget.set(targetPath, map);
    }
    if (emojis.length === 0) map.delete(uid);
    else map.set(uid, emojis);
  }

  function ingestRecord(rec: RecordEnvelope): void {
    if (!rec || typeof rec.path !== "string") return;
    if (rec.collection === ns) {
      threadsById.set(rec.id, rec);
      return;
    }
    const rm = replyRe.exec(rec.collection);
    if (rm) {
      let map = repliesByThread.get(rm[1]!);
      if (!map) {
        map = new Map();
        repliesByThread.set(rm[1]!, map);
      }
      map.set(rec.id, rec);
      return;
    }
    const trm = threadReactionRe.exec(rec.collection);
    if (trm) {
      setUserReaction(`${ns}/${trm[1]!}`, rec.id, rec.data.emojis);
      return;
    }
    const rrm = replyReactionRe.exec(rec.collection);
    if (rrm) {
      setUserReaction(`${ns}/${rrm[1]!}/replies/${rrm[2]!}`, rec.id, rec.data.emojis);
    }
  }

  function removeRecord(rec: RecordEnvelope): void {
    if (!rec || typeof rec.path !== "string") return;
    if (rec.collection === ns) {
      threadsById.delete(rec.id);
      repliesByThread.delete(rec.id);
      reactionsByTarget.delete(rec.path);
      onThreadRemoved?.(rec.id);
      return;
    }
    const rm = replyRe.exec(rec.collection);
    if (rm) {
      repliesByThread.get(rm[1]!)?.delete(rec.id);
      reactionsByTarget.delete(rec.path);
      return;
    }
    const trm = threadReactionRe.exec(rec.collection);
    if (trm) {
      reactionsByTarget.get(`${ns}/${trm[1]!}`)?.delete(rec.id);
      return;
    }
    const rrm = replyReactionRe.exec(rec.collection);
    if (rrm) {
      reactionsByTarget.get(`${ns}/${rrm[1]!}/replies/${rrm[2]!}`)?.delete(rec.id);
    }
  }

  function clearRecords(): void {
    threadsById.clear();
    repliesByThread.clear();
    reactionsByTarget.clear();
  }

  function getAllRecords(): RecordEnvelope[] {
    return [
      ...threadsById.values(),
      ...[...repliesByThread.values()].flatMap((m) => [...m.values()]),
    ];
  }

  function getReplies(threadId: string): RecordEnvelope[] {
    const m = repliesByThread.get(threadId);
    return m ? [...m.values()].sort((a, b) => (a.createdAt || "").localeCompare(b.createdAt || "")) : [];
  }

  function aggregatedReactionsFor(targetPath: string): Array<{ emoji: string; users: string[] }> {
    const byUser = reactionsByTarget.get(targetPath);
    if (!byUser || byUser.size === 0) return [];
    const byEmoji = new Map<string, string[]>();
    for (const [uid, emojis] of byUser.entries()) {
      for (const em of emojis) {
        let list = byEmoji.get(em);
        if (!list) {
          list = [];
          byEmoji.set(em, list);
        }
        if (!list.includes(uid)) list.push(uid);
      }
    }
    return [...byEmoji.entries()].map(([emoji, users]) => ({ emoji, users }));
  }

  function isKnownAgentHandle(handle: string): boolean {
    const clean = slugifyMentionHandle(handle);
    if (clean === "agent") return true;
    return dbAgents.some((a) => slugifyMentionHandle(a.handle || a.name) === clean);
  }

  function threadMentionsAgent(thread: RecordEnvelope): boolean {
    const rootMentions = Array.isArray(thread.data.mentions) ? (thread.data.mentions as string[]) : [];
    if (rootMentions.some((m) => isKnownAgentHandle(m))) return true;
    const replies = repliesByThread.get(thread.id);
    if (replies) {
      for (const r of replies.values()) {
        const rm = Array.isArray(r.data.mentions) ? (r.data.mentions as string[]) : [];
        if (rm.some((m) => isKnownAgentHandle(m))) return true;
      }
    }
    return false;
  }

  function getMentionCandidates(): MentionCandidate[] {
    const byHandle = new Map<string, MentionCandidate>();
    for (const ag of dbAgents) {
      const handle = slugifyMentionHandle(ag.handle || ag.name);
      byHandle.set(handle, { handle, name: ag.name || handle, isAgent: true });
    }
    if (byHandle.size === 0) {
      byHandle.set("agent", { handle: "agent", name: "Agent", isAgent: true });
    }
    for (const v of presenceViewers) {
      const handle = slugifyMentionHandle(v.name || v.id);
      if (!byHandle.has(handle)) byHandle.set(handle, { handle, name: v.name || handle, isAgent: false });
    }
    for (const t of threadsById.values()) {
      const a = t.data.author as CommentAuthorData | undefined;
      if (a?.name) {
        const handle = slugifyMentionHandle(a.handle || a.name);
        if (!byHandle.has(handle)) {
          byHandle.set(handle, { handle, name: a.name, isAgent: a.type === "agent" || Boolean(a.agentName) });
        }
      }
    }
    return [...byHandle.values()];
  }

  return {
    threadsById,
    repliesByThread,
    reactionsByTarget,
    detachedIds,
    ingestRecord,
    removeRecord,
    clearRecords,
    getAllRecords,
    getReplies,
    aggregatedReactionsFor,
    isKnownAgentHandle,
    threadMentionsAgent,
    getMentionCandidates,
    setDbAgents(actors) {
      dbAgents = actors;
    },
    setPresenceViewers(viewers) {
      presenceViewers = viewers;
    },
    setDetachedIds(ids) {
      detachedIds.clear();
      for (const id of ids) detachedIds.add(id);
    },
  };
}
