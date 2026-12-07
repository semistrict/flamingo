/**
 * A Durable Object's scheduled tasks, multiplexed onto its one alarm: one row per task kind, due
 * at `run_at`. Tasks are "continue this work" jobs (flush usage, collect garbage, rebuild the
 * index, re-encrypt rows): a task that has more to do schedules itself again, and running one
 * earlier than asked is harmless.
 *
 * No task is lost by failing:
 *
 * - a due task is **claimed** before it runs: its `run_at` moves to a retry time (exponential
 *   backoff on its consecutive failures), in storage, so a task that throws, or an object evicted
 *   while one runs, runs again then;
 * - when it should run if all goes well is kept apart from that retry time: `requested_at` is the
 *   earliest time it was scheduled for since it was claimed. After a successful run the task runs
 *   exactly then, or is removed if nobody scheduled it again while it ran, so work requested
 *   meanwhile is never dropped and a task that schedules its own next run is not pulled forward to
 *   the retry time;
 * - a failure is caught, recorded (`attempts`, `last_error`) and reported, and the other due tasks
 *   still run: one failing task never starves the rest. Likewise a task that cannot run now (the
 *   database's data keys could not be loaded, and it needs them) is pushed back with the same
 *   backoff while the others run.
 */

export const SCHEDULED_TASKS_SQL = `
  CREATE TABLE IF NOT EXISTS _scheduled_tasks (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    run_at INTEGER NOT NULL,
    requested_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  );
`;

/** Columns tables created by earlier versions lack (see `addMissingColumns`). */
export const SCHEDULED_TASK_COLUMN_MIGRATIONS = [
  ["_scheduled_tasks", "requested_at", "INTEGER"],
  ["_scheduled_tasks", "attempts", "INTEGER NOT NULL DEFAULT 0"],
  ["_scheduled_tasks", "last_error", "TEXT"],
] as const;

/** The first retry of a failed task waits this long… */
export const TASK_RETRY_BASE_MS = 15_000;
/** …each further consecutive failure doubles it, up to this. */
export const TASK_RETRY_MAX_MS = 15 * 60_000;

/** How long a task waits before its `attempts`-th consecutive attempt is retried. */
export function taskRetryDelay(attempts: number): number {
  return Math.min(TASK_RETRY_MAX_MS, TASK_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export interface ScheduledTaskState {
  kind: string;
  runAt: number;
  attempts: number;
  lastError: string | null;
}

export class ScheduledTasks {
  readonly #sql: SqlStorage;
  readonly #setAlarm: (at: number) => Promise<void>;
  readonly #deleteAlarm: () => Promise<void>;
  readonly #run: (kind: string, now: number) => Promise<void>;
  readonly #onFailed: (kind: string, err: unknown, attempts: number) => Promise<void>;
  /** Time source (tests move it instead of sleeping). */
  clock: { now(): number } = { now: () => Date.now() };
  #held = false;

  constructor(deps: {
    sql: SqlStorage;
    setAlarm(at: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    /** Run one task. Throwing leaves it scheduled for a retry. */
    run(kind: string, now: number): Promise<void>;
    /** A task failed (it is retried after a backoff). Must not throw. */
    onFailed?(kind: string, err: unknown, attempts: number): Promise<void>;
  }) {
    this.#sql = deps.sql;
    this.#setAlarm = deps.setAlarm;
    this.#deleteAlarm = deps.deleteAlarm;
    this.#run = deps.run;
    this.#onFailed = deps.onFailed ?? (async () => undefined);
  }

  /** Schedule `kind` to run at `runAt` at the latest (an earlier schedule stands). */
  scheduleSync(kind: string, runAt: number): void {
    this.#sql.exec(
      `INSERT INTO _scheduled_tasks (id, kind, run_at, requested_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         run_at = MIN(run_at, excluded.run_at),
         requested_at = MIN(COALESCE(requested_at, excluded.requested_at), excluded.requested_at)`,
      kind,
      kind,
      runAt,
      runAt,
    );
    void this.#arm();
  }

  /**
   * Run every due task, one at a time (the alarm). Never throws for a task's failure.
   *
   * With `blocked`, the tasks it `blocks` cannot run now (e.g. they need keys that could not be
   * loaded): each counts as a failed attempt with its `error`, and is retried after the backoff.
   * The failure is not passed to `onFailed` (whoever blocked them reports it). The other due tasks
   * run as usual.
   */
  async runDue(blocked?: { blocks(kind: string): boolean; error: unknown }): Promise<void> {
    const now = this.clock.now();
    const due = this.#sql
      .exec<{ id: string }>("SELECT id FROM _scheduled_tasks WHERE run_at <= ? ORDER BY run_at, id", now)
      .toArray();
    for (const { id } of due) await this.#runOne(id, blocked);
    await this.#arm();
  }

  /** Every scheduled task, soonest first (status and tests). */
  listSync(): ScheduledTaskState[] {
    return this.#sql
      .exec<{ kind: string; run_at: number; attempts: number; last_error: string | null }>(
        "SELECT kind, run_at, attempts, last_error FROM _scheduled_tasks ORDER BY run_at, id",
      )
      .toArray()
      .map((t) => ({ kind: t.kind, runAt: t.run_at, attempts: t.attempts, lastError: t.last_error }));
  }

  /**
   * Arm the alarm for the soonest task, if any (on start: the alarm is not part of the stored
   * data, so storage restored to a point in time may hold due tasks and no alarm).
   */
  async resume(): Promise<void> {
    await this.#arm();
  }

  /** Forget every task and disarm the alarm: the object's data is gone, so no work is left to continue. */
  async clear(): Promise<void> {
    this.#sql.exec("DELETE FROM _scheduled_tasks");
    await this.#deleteAlarm();
  }

  /**
   * Stop arming the object's alarm (tests): the runtime then never runs tasks on its own, and the
   * test runs them, deterministically, through the alarm handler.
   */
  async hold(): Promise<void> {
    this.#held = true;
    await this.#deleteAlarm();
  }

  async #runOne(id: string, blocked: { blocks(kind: string): boolean; error: unknown } | undefined): Promise<void> {
    const now = this.clock.now();
    // Claim it (unless something else already did): it runs again at the retry time unless it
    // succeeds, and this run answers every request made so far.
    const task = this.#sql
      .exec<{ kind: string; attempts: number }>("SELECT kind, attempts FROM _scheduled_tasks WHERE id = ? AND run_at <= ?", id, now)
      .toArray()[0];
    if (!task) return;
    const claimed = { ...task, attempts: task.attempts + 1 };
    const retryAt = now + taskRetryDelay(claimed.attempts);
    this.#sql.exec(
      "UPDATE _scheduled_tasks SET run_at = ?, requested_at = NULL, attempts = ? WHERE id = ?",
      retryAt,
      claimed.attempts,
      id,
    );
    // Back off, even if the task asked to continue at once before it failed.
    const fail = (err: unknown) => {
      this.#sql.exec(
        "UPDATE _scheduled_tasks SET run_at = ?, last_error = ? WHERE id = ?",
        retryAt,
        err instanceof Error ? err.message : String(err),
        id,
      );
      console.error(`Scheduled task '${claimed.kind}' failed (attempt ${claimed.attempts}); it is retried.`, err);
    };
    if (blocked?.blocks(claimed.kind)) {
      fail(blocked.error);
      return;
    }
    try {
      await this.#run(claimed.kind, now);
    } catch (err) {
      fail(err);
      await this.#onFailed(claimed.kind, err, claimed.attempts);
      return;
    }
    // Done: remove it, unless it was scheduled again while it ran (then it runs exactly as scheduled).
    this.#sql.exec("DELETE FROM _scheduled_tasks WHERE id = ? AND requested_at IS NULL", id);
    this.#sql.exec(
      "UPDATE _scheduled_tasks SET run_at = requested_at, requested_at = NULL, attempts = 0, last_error = NULL WHERE id = ?",
      id,
    );
  }

  async #arm(): Promise<void> {
    if (this.#held) return;
    const next = this.#sql.exec<{ next: number | null }>("SELECT MIN(run_at) AS next FROM _scheduled_tasks").one().next;
    if (next !== null) await this.#setAlarm(next);
  }
}
