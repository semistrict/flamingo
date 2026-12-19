export type OrgChangeArea =
  | "databases"
  | "folders"
  | "teams"
  | "theme"
  | "connections"
  | "access"
  | "audit";

export const ALL_ORG_CHANGE_AREAS: readonly OrgChangeArea[] = [
  "databases", "folders", "teams", "theme", "connections", "access", "audit",
];

export interface OrgWatchInput { afterSeq?: number; timeoutMs?: number }
export interface OrgWatchResult { seq: number; areas: OrgChangeArea[]; timedOut: boolean }

const DEFAULT_TIMEOUT_MS = 25_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 25_000;
const RING_BUFFER_SIZE = 64;
const MAX_FOLLOWERS = 256;

interface OrgFollower { wake(): void; evict(): void }

/**
 * Zero-polling in-memory change hub for `OrgDO`.
 * Followers suspend on a Promise in DO memory (0 SQLite reads while idle) and wake immediately on commit.
 */
export class OrgEventHub {
  private seq = 0;
  private readonly history: Array<{ seq: number; areas: OrgChangeArea[] }> = [];
  private readonly followers = new Set<OrgFollower>();

  get currentSeq(): number { return this.seq; }

  emit(areas: readonly OrgChangeArea[]): number {
    const unique = [...new Set(areas)];
    if (unique.length === 0) return this.seq;
    this.seq += 1;
    this.history.push({ seq: this.seq, areas: unique });
    if (this.history.length > RING_BUFFER_SIZE) this.history.shift();
    for (const follower of [...this.followers]) follower.wake();
    return this.seq;
  }

  watch(input?: OrgWatchInput): Promise<OrgWatchResult> {
    const rawTimeout = input?.timeoutMs;
    const timeoutMs =
      typeof rawTimeout === "number" && Number.isFinite(rawTimeout)
        ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(rawTimeout)))
        : DEFAULT_TIMEOUT_MS;

    const rawAfterSeq = input?.afterSeq;
    const hasAfterSeq = typeof rawAfterSeq === "number" && Number.isFinite(rawAfterSeq);
    const afterSeq = hasAfterSeq ? Math.floor(rawAfterSeq) : this.seq;
    if (hasAfterSeq && afterSeq < this.seq) {
      return Promise.resolve({ seq: this.seq, areas: this.areasSince(afterSeq), timedOut: false });
    }

    const baseline = this.seq;
    return new Promise<OrgWatchResult>((resolve) => {
      let settled = false;
      const finish = (timedOut: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.followers.delete(follower);
        resolve({ seq: this.seq, areas: timedOut ? [] : this.areasSince(baseline), timedOut });
      };
      const follower: OrgFollower = { wake: () => finish(false), evict: () => finish(true) };
      const timer = setTimeout(() => finish(true), timeoutMs);
      if (this.followers.size >= MAX_FOLLOWERS) this.followers.values().next().value?.evict();
      this.followers.add(follower);
    });
  }

  private areasSince(afterSeq: number): OrgChangeArea[] {
    if (afterSeq >= this.seq) return [];
    const oldest = this.history[0];
    if (!oldest || afterSeq < oldest.seq - 1) return [...ALL_ORG_CHANGE_AREAS];
    const merged = new Set<OrgChangeArea>();
    for (const entry of this.history) {
      if (entry.seq > afterSeq) for (const area of entry.areas) merged.add(area);
    }
    return [...merged];
  }
}
