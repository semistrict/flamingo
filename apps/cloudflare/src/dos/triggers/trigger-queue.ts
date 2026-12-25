/**
 * The calls triggers owe (`_trigger_events`): one row per trigger and document, however often the
 * document is written meanwhile, since a call tells how the document is now. A row is written in
 * the transaction of the write that asked for it, and removed only once its call succeeded.
 */
export const TRIGGER_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS _triggers (
    name TEXT PRIMARY KEY,
    spec_json TEXT NOT NULL,
    -- Documents up to this path have been looked at for the times they hold (null: all have).
    backfill_after TEXT,
    last_run_at TEXT,
    last_status TEXT,
    last_error TEXT
  );

  CREATE TABLE IF NOT EXISTS _trigger_events (
    trigger_name TEXT NOT NULL,
    path TEXT NOT NULL,
    -- The write that last asked for this call: a call under way answers for it only if it is unchanged.
    seq INTEGER NOT NULL,
    -- Whether the last call for the document, or the first write since, found it.
    existed INTEGER NOT NULL,
    run_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (trigger_name, path)
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_trigger_events_due ON _trigger_events (trigger_name, run_at);
`;

/** The first retry of a failed call waits this long, each further one twice as long, up to {@link RETRY_MAX_MS}. */
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 15 * 60_000;
/** After this many failed calls (about half an hour) an event is given up. */
export const MAX_TRIGGER_ATTEMPTS = 8;

export const triggerRetryDelay = (attempts: number): number => Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));

/** One call owed. */
export interface QueuedEvent {
  path: string;
  seq: number;
  existed: boolean;
  attempts: number;
}

type EventRow = { path: string; seq: number; existed: number; attempts: number };

export class TriggerQueue {
  readonly #sql: SqlStorage;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  /**
   * Owe a call for a written document. One already owed stands for both, and a failing one keeps
   * its backoff.
   */
  addWriteSync(trigger: string, event: { path: string; seq: number; existed: boolean }, now: number): void {
    this.#sql.exec(
      `INSERT INTO _trigger_events (trigger_name, path, seq, existed, run_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (trigger_name, path) DO UPDATE SET seq = excluded.seq`,
      trigger,
      event.path,
      event.seq,
      event.existed ? 1 : 0,
      now,
    );
  }

  /** Owe a call at the time a document names now, instead of any it named before. */
  setTimeSync(trigger: string, event: { path: string; seq: number }, at: number): void {
    this.#sql.exec(
      `INSERT INTO _trigger_events (trigger_name, path, seq, existed, run_at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT (trigger_name, path) DO UPDATE SET seq = excluded.seq, run_at = excluded.run_at, attempts = 0`,
      trigger,
      event.path,
      event.seq,
      at,
    );
  }

  /** {@link setTimeSync} for a document found while looking for times, unless a write since has set its own. */
  setFoundTimeSync(trigger: string, event: { path: string; seq: number }, at: number): void {
    this.#sql.exec(
      "INSERT OR IGNORE INTO _trigger_events (trigger_name, path, seq, existed, run_at) VALUES (?, ?, ?, 1, ?)",
      trigger,
      event.path,
      event.seq,
      at,
    );
  }

  cancelSync(trigger: string, path: string): void {
    this.#sql.exec("DELETE FROM _trigger_events WHERE trigger_name = ? AND path = ?", trigger, path);
  }

  clearSync(trigger: string): void {
    this.#sql.exec("DELETE FROM _trigger_events WHERE trigger_name = ?", trigger);
  }

  clearAllSync(): void {
    this.#sql.exec("DELETE FROM _trigger_events");
  }

  /** The triggers with calls due, longest overdue first. */
  dueTriggersSync(now: number, limit: number): string[] {
    return this.#sql
      .exec<{ trigger_name: string }>(
        "SELECT trigger_name FROM _trigger_events WHERE run_at <= ? GROUP BY trigger_name ORDER BY MIN(run_at), trigger_name LIMIT ?",
        now,
        limit,
      )
      .toArray()
      .map((row) => row.trigger_name);
  }

  /**
   * The next due calls of a trigger, to make in one run. One that failed before runs alone, so
   * that whatever it does to a run it does to no other.
   */
  dueSync(trigger: string, now: number, limit: number): QueuedEvent[] {
    const due = this.#sql
      .exec<EventRow>(
        "SELECT path, seq, existed, attempts FROM _trigger_events WHERE trigger_name = ? AND run_at <= ? ORDER BY run_at, seq LIMIT ?",
        trigger,
        now,
        limit,
      )
      .toArray()
      .map((row) => ({ ...row, existed: row.existed === 1 }));
    const failed = due.findIndex(({ attempts }) => attempts > 0);
    return failed === 0 ? due.slice(0, 1) : failed > 0 ? due.slice(0, failed) : due;
  }

  /** Count a call before it is made: an object evicted during it makes it again after the backoff. */
  claimSync(trigger: string, event: QueuedEvent, now: number): void {
    const attempts = event.attempts + 1;
    this.#sql.exec(
      "UPDATE _trigger_events SET attempts = ?, run_at = ? WHERE trigger_name = ? AND path = ? AND seq = ?",
      attempts,
      now + triggerRetryDelay(attempts),
      trigger,
      event.path,
      event.seq,
    );
  }

  /** A claimed call that was not made after all is due as before. */
  releaseSync(trigger: string, event: QueuedEvent, now: number): void {
    this.#sql.exec(
      "UPDATE _trigger_events SET attempts = ?, run_at = ? WHERE trigger_name = ? AND path = ? AND seq = ?",
      event.attempts,
      now,
      trigger,
      event.path,
      event.seq,
    );
  }

  /** A call succeeded, or is given up. A write trigger's document written meanwhile is owed another. */
  settleSync(trigger: string, event: QueuedEvent, outcome: { exists: boolean; now: number }): void {
    this.#sql.exec("DELETE FROM _trigger_events WHERE trigger_name = ? AND path = ? AND seq = ?", trigger, event.path, event.seq);
    // Left over: rearmed for a new time (`attempts` is 0 again), or written during the call.
    this.#sql.exec(
      "UPDATE _trigger_events SET existed = ?, attempts = 0, run_at = ? WHERE trigger_name = ? AND path = ? AND attempts > 0",
      outcome.exists ? 1 : 0,
      outcome.now,
      trigger,
      event.path,
    );
  }

  nextRunSync(): number | null {
    return this.#sql.exec<{ next: number | null }>("SELECT MIN(run_at) AS next FROM _trigger_events").one().next;
  }

  /** How many calls each trigger owes, and when it is next called. */
  summarySync(): Map<string, { pending: number; nextRunAt: number }> {
    return new Map(
      this.#sql
        .exec<{ trigger_name: string; pending: number; next: number }>(
          "SELECT trigger_name, COUNT(*) AS pending, MIN(run_at) AS next FROM _trigger_events GROUP BY trigger_name",
        )
        .toArray()
        .map((row) => [row.trigger_name, { pending: row.pending, nextRunAt: row.next }]),
    );
  }
}
