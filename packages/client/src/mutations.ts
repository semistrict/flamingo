import { createId, type RecordEnvelope } from "@flamingo/protocol";
import { collectionPathOf, docIdOf, matchesQueryScope } from "./query-eval.ts";

export type OptimisticOp =
  | { kind: "create"; collection: string; id: string; path: string; data: Record<string, unknown> }
  | { kind: "update"; path: string; patch: Record<string, unknown> }
  | { kind: "delete"; path: string };

export interface PendingMutation {
  readonly id: string;
  readonly order: number;
  readonly ops: readonly OptimisticOp[];
  readonly createdAt: string;
  commitSeq: number | null;
  confirmedAt: number | null;
}

export interface ActiveQueryWatermark {
  readonly scope: { collection: string; collectionGroup: boolean; recursive: boolean };
  readonly serverSeq: number;
  getServerRecord(path: string): RecordEnvelope<object> | undefined;
}

const CONFIRMED_CLEANUP_TIMEOUT_MS = 10_000;

/**
 * Shared client-side pending mutation ledger with sequence-watermark reconciliation.
 *
 * - Writes register immediately (`begin`), notifying all active `LiveQuery` views at 0ms.
 * - Server confirmation (via RPC `commitSeq` or echoed WS `clientMutationId`) stamps `commitSeq`
 *   rather than deleting immediately, preventing RPC-before-WebSocket snap-back flicker and
 *   preventing double-application when a WS event arrives before the RPC reply.
 * - Once every overlapping active `LiveQuery` reaches `serverSeq >= commitSeq` (or after a short
 *   timeout for non-matching queries), the mutation is pruned automatically.
 * - Failures call `rollback` to drop the pending mutation and restore authoritative server state.
 */
export class MutationLedger {
  private readonly mutations = new Map<string, PendingMutation>();
  private readonly listeners = new Set<() => void>();
  private readonly queries = new Set<ActiveQueryWatermark>();
  private readonly cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private nextOrder = 0;
  private _version = 0;

  get version(): number {
    return this._version;
  }

  get size(): number {
    return this.mutations.size;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  registerQuery(query: ActiveQueryWatermark): () => void {
    this.queries.add(query);
    return () => {
      this.queries.delete(query);
      this.cleanupConfirmed();
    };
  }

  /** Look up a known authoritative record across any active LiveQuery (enables cross-query optimistic moves). */
  findKnownRecord(path: string): RecordEnvelope<object> | undefined {
    for (const q of this.queries) {
      const rec = q.getServerRecord(path);
      if (rec) return rec;
    }
    return undefined;
  }

  /** All pending mutations in submission order that still apply on top of `serverSeq`. */
  pendingForSeq(serverSeq: number): PendingMutation[] {
    if (this.mutations.size === 0) return [];
    const out: PendingMutation[] = [];
    for (const mut of this.mutations.values()) {
      if (mut.commitSeq === null || mut.commitSeq > serverSeq) {
        out.push(mut);
      }
    }
    out.sort((a, b) => a.order - b.order);
    return out;
  }

  begin(ops: OptimisticOp[]): string {
    this.nextOrder += 1;
    const id = createId("event");
    this.mutations.set(id, {
      id,
      order: this.nextOrder,
      ops,
      createdAt: new Date().toISOString(),
      commitSeq: null,
      confirmedAt: null,
    });
    try {
      this.bumpAndNotify();
    } catch (err) {
      this.deleteMutation(id);
      throw err;
    }
    return id;
  }

  confirm(id: string, commitSeq?: number): void {
    const mut = this.mutations.get(id);
    if (!mut) return;
    if (typeof commitSeq === "number" && commitSeq > 0) {
      mut.commitSeq = mut.commitSeq === null ? commitSeq : Math.max(mut.commitSeq, commitSeq);
      mut.confirmedAt = mut.confirmedAt ?? Date.now();
      const deleted = this.tryPruneMutation(mut);
      if (!deleted && !this.cleanupTimers.has(id)) {
        const timer = setTimeout(() => {
          this.cleanupTimers.delete(id);
          if (this.mutations.delete(id)) {
            this.bumpAndNotify();
          }
        }, CONFIRMED_CLEANUP_TIMEOUT_MS);
        this.cleanupTimers.set(id, timer);
      }
      this.bumpAndNotify();
      return;
    }
    // No server commitSeq (e.g., mock transport in unit tests): drop immediately.
    this.deleteMutation(id);
    this.bumpAndNotify();
  }

  rollback(id: string): void {
    if (this.deleteMutation(id)) {
      this.bumpAndNotify();
    }
  }

  /** Called whenever a LiveQuery advances its `serverSeq`. */
  cleanupConfirmed(): void {
    let removed = false;
    for (const mut of [...this.mutations.values()]) {
      if (mut.commitSeq !== null && this.tryPruneMutation(mut)) {
        removed = true;
      }
    }
    if (removed) {
      this._version += 1;
    }
  }

  private tryPruneMutation(mut: PendingMutation): boolean {
    if (mut.commitSeq === null) return false;
    let hasOverlapping = false;
    for (const query of this.queries) {
      const overlaps = mut.ops.some((op) =>
        matchesQueryScope(
          query.scope,
          op.path,
          op.kind === "create" ? op.collection : collectionPathOf(op.path),
        ),
      );
      if (!overlaps) continue;
      hasOverlapping = true;
      if (query.serverSeq < mut.commitSeq) {
        return false;
      }
    }
    // Either every overlapping query has already incorporated `commitSeq`, or no active query watches it.
    void hasOverlapping;
    return this.deleteMutation(mut.id);
  }

  private deleteMutation(id: string): boolean {
    const timer = this.cleanupTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.cleanupTimers.delete(id);
    }
    return this.mutations.delete(id);
  }

  private bumpAndNotify(): void {
    this._version += 1;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

export function syntheticRecord(
  collection: string,
  id: string,
  path: string,
  data: Record<string, unknown>,
  nowIso: string,
): RecordEnvelope {
  return {
    id: id || docIdOf(path),
    path,
    collection,
    version: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
    ownerId: null,
    sessionId: null,
    createdBy: null,
    updatedBy: null,
    data,
  };
}
