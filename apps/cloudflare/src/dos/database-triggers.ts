import {
  matchPathTemplate,
  type AuthContext,
  type RecordEnvelope,
  type SiteChangeArea,
  type TriggerSpec,
  type TriggerStatus,
} from "@flamingo/protocol";
import { dueAt, isTimeTrigger, pendingEventType, triggerEffect, type TriggerEvent } from "@flamingo/core";
import type { Env } from "../env.ts";
import type { DatabaseActivityInput } from "./database-observability.ts";
import type { RecordStore } from "./record-store.ts";
import { callingTrigger, runTriggerCalls, triggerAuth, type TriggerOutcome } from "./triggers/trigger-run.ts";
import { MAX_TRIGGER_ATTEMPTS, TriggerQueue, type QueuedEvent } from "./triggers/trigger-queue.ts";

export { TRIGGER_TABLES_SQL } from "./triggers/trigger-queue.ts";

/** Triggers run side by side in one tick of the alarm, and the most calls each makes in it. */
const MAX_TRIGGERS_PER_TICK = 5;
const MAX_EVENTS_PER_RUN = 50;
/** Documents handed to one run together, as JSON (a larger one goes alone). */
const MAX_RUN_JSON_LENGTH = 1024 * 1024;
/** Documents looked at in one tick for the times they already hold. */
const BACKFILL_BATCH = 250;
/** A trigger's call that names its own next time waits at least this long for it. */
const MIN_REARM_MS = 1_000;
const MAX_ERROR_LENGTH = 1_000;
const FAILURE_NOTICE_INTERVAL_MS = 15 * 60_000;

interface SiteIdentity {
  orgId: string;
  databaseId: string;
  name: string;
}

/** A document written, and the sequence number the write got. */
interface WrittenDocument {
  seq: number;
  before: RecordEnvelope | null;
  after: RecordEnvelope | null;
}

export interface DatabaseTriggersDependencies {
  sql: SqlStorage;
  transactionSync<T>(fn: () => T): T;
  env: Env;
  records: Pick<RecordStore, "pageSync">;
  /** A document as reads return it. */
  getRecordSync(path: string): RecordEnvelope | null;
  expandRecordAssets(record: RecordEnvelope, auth: AuthContext): Promise<RecordEnvelope>;
  /** The sequence number of the last write. */
  currentSeqSync(): number;
  getMetaSync(): SiteIdentity | null;
  assertOwner(auth: AuthContext, action: string): AuthContext;
  /** Have {@link DatabaseTriggersStore.runDue} called at `runAt` at the latest. */
  scheduleRunSync(runAt: number): void;
  emitActivity(meta: SiteIdentity, auth: AuthContext, input: DatabaseActivityInput): Promise<void>;
  broadcastInvalidation(areas: readonly SiteChangeArea[]): void;
}

type TriggerRow = {
  name: string;
  spec_json: string;
  backfill_after: string | null;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
};

/**
 * Triggers (`triggers` in flamingo.jsonc): calls to stored bindings because of documents, each
 * made at least once. Writes queue them in their own transaction ({@link TriggerQueue}), and the
 * alarm makes them ({@link runTriggerCalls}).
 */
export class DatabaseTriggersStore {
  readonly #deps: DatabaseTriggersDependencies;
  readonly #queue: TriggerQueue;
  #specs: TriggerSpec[] | null = null;

  constructor(deps: DatabaseTriggersDependencies) {
    this.#deps = deps;
    this.#queue = new TriggerQueue(deps.sql);
  }

  /* ----------------------------- Declarations ----------------------------- */

  /** Install the triggers a Git push declares (inside its transaction). What they already owe stays, unless they now concern other documents. */
  syncFromGitSync(specs: readonly TriggerSpec[]): { changed: boolean } {
    const installed = new Map(this.#rowsSync().map((row) => [row.name, row]));
    let changed = false;
    for (const name of installed.keys()) {
      if (specs.some((spec) => spec.name === name)) continue;
      this.#queue.clearSync(name);
      this.#deps.sql.exec("DELETE FROM _triggers WHERE name = ?", name);
      changed = true;
    }
    for (const spec of specs) {
      const row = installed.get(spec.name);
      const json = JSON.stringify(spec);
      if (row?.spec_json === json) continue;
      changed = true;
      const before = row && (JSON.parse(row.spec_json) as TriggerSpec);
      if (before && concerns(before) === concerns(spec)) {
        this.#deps.sql.exec("UPDATE _triggers SET spec_json = ? WHERE name = ?", json, spec.name);
        continue;
      }
      this.#queue.clearSync(spec.name);
      this.#deps.sql.exec(
        "INSERT OR REPLACE INTO _triggers (name, spec_json, backfill_after) VALUES (?, ?, ?)",
        spec.name,
        json,
        isTimeTrigger(spec) ? "" : null,
      );
      if (isTimeTrigger(spec)) this.#deps.scheduleRunSync(Date.now());
    }
    this.#specs = null;
    return { changed };
  }

  /** The documents were replaced (a restored checkpoint): owe what the times in them ask for, and nothing else. */
  restartSync(): void {
    this.#queue.clearAllSync();
    for (const spec of this.#specsSync().filter(isTimeTrigger)) {
      this.#deps.sql.exec("UPDATE _triggers SET backfill_after = '' WHERE name = ?", spec.name);
      this.#deps.scheduleRunSync(Date.now());
    }
  }

  purgeSync(): void {
    this.#queue.clearAllSync();
    this.#deps.sql.exec("DELETE FROM _triggers");
    this.#specs = null;
  }

  list(auth: AuthContext): TriggerStatus[] {
    this.#deps.assertOwner(auth, "list triggers");
    const owed = this.#queue.summarySync();
    return this.#rowsSync().map((row) => {
      const queued = owed.get(row.name);
      return {
        ...(JSON.parse(row.spec_json) as TriggerSpec),
        pending: queued?.pending ?? 0,
        nextRunAt: queued ? new Date(queued.nextRunAt).toISOString() : null,
        lastRunAt: row.last_run_at,
        lastStatus: row.last_status as TriggerStatus["lastStatus"],
        lastError: row.last_error,
      };
    });
  }

  /* ----------------------------- Writes ----------------------------- */

  /**
   * Queue the calls that writes ask for, in their transaction. What a write trigger's own call
   * writes triggers no write triggers, so none can set itself off, alone or through others.
   */
  recordWritesSync(auth: AuthContext, written: readonly WrittenDocument[]): void {
    const specs = this.#specsSync();
    if (specs.length === 0) return;
    const caller = callingTrigger(auth);
    const callerSpec = specs.find(({ name }) => name === caller);
    const fromWriteTrigger = caller !== null && !(callerSpec && isTimeTrigger(callerSpec));
    const now = Date.now();
    let runAt = Infinity;
    for (const spec of specs) {
      if (fromWriteTrigger && !isTimeTrigger(spec)) continue;
      for (const { seq, before, after } of written) {
        const effect = triggerEffect(spec, before, after);
        if (!effect) continue;
        const { path } = (after ?? before)!;
        if (effect.kind === "cancel") {
          this.#queue.cancelSync(spec.name, path);
        } else if (effect.at === null) {
          this.#queue.addWriteSync(spec.name, { path, seq, existed: effect.existed }, now);
          runAt = now;
        } else {
          const at = caller === null ? effect.at : Math.max(effect.at, now + MIN_REARM_MS);
          this.#queue.setTimeSync(spec.name, { path, seq }, at);
          runAt = Math.min(runAt, at);
        }
      }
    }
    if (runAt !== Infinity) this.#deps.scheduleRunSync(runAt);
  }

  /* ----------------------------- Calls ----------------------------- */

  /** Make the calls that are due (from the alarm). */
  async runDue(now = Date.now()): Promise<void> {
    const meta = this.#deps.getMetaSync();
    if (!meta) return;
    const lookingForTimes = this.#backfillSync();
    const specs = new Map(this.#specsSync().map((spec) => [spec.name, spec]));
    const due = this.#queue.dueTriggersSync(now, MAX_TRIGGERS_PER_TICK);
    await Promise.all(due.map((name) => this.#runTrigger(meta, specs.get(name)!, now)));
    const next = lookingForTimes ? Date.now() : this.#queue.nextRunSync();
    if (next !== null) this.#deps.scheduleRunSync(next);
  }

  async #runTrigger(meta: SiteIdentity, spec: TriggerSpec, now: number): Promise<void> {
    const auth = triggerAuth(meta.orgId, spec.name);
    const calls = await this.#claim(spec, auth, now);
    if (calls.length === 0) return;
    const outcomes = await runTriggerCalls(
      this.#deps.env,
      { orgId: meta.orgId, databaseId: meta.databaseId },
      { trigger: spec.name, bindingName: spec.bindingName, method: spec.method },
      calls.map(({ event }) => event),
    );
    const givenUp = this.#deps.transactionSync(() => this.#settleSync(spec, calls, outcomes));
    const failure = outcomes.find((outcome) => outcome.status === "error");
    if (failure) await this.#reportFailure(meta, auth, spec, failure.message, givenUp);
  }

  /** The next calls to make, counted as made (see {@link TriggerQueue.claimSync}). */
  async #claim(spec: TriggerSpec, auth: AuthContext, now: number): Promise<Array<{ queued: QueuedEvent; event: TriggerEvent }>> {
    const claimed = this.#deps.transactionSync(() => {
      const calls: Array<{ queued: QueuedEvent; event: TriggerEvent }> = [];
      let size = 0;
      for (const queued of this.#queue.dueSync(spec.name, now, MAX_EVENTS_PER_RUN)) {
        const record = this.#deps.getRecordSync(queued.path);
        const type = pendingEventType(spec, queued.existed, record !== null);
        if (type === null) {
          this.#queue.settleSync(spec.name, queued, { exists: record !== null, now });
          continue;
        }
        size += JSON.stringify(record).length;
        if (calls.length > 0 && size > MAX_RUN_JSON_LENGTH) break;
        this.#queue.claimSync(spec.name, queued, now);
        const params = matchPathTemplate(spec.match, queued.path)!;
        calls.push({
          queued,
          event: { trigger: spec.name, type, path: queued.path, params, seq: queued.seq, attempt: queued.attempts + 1, record },
        });
      }
      return calls;
    });
    return Promise.all(
      claimed.map(async ({ queued, event }) => ({
        queued,
        event: { ...event, record: event.record && (await this.#deps.expandRecordAssets(event.record, auth)) },
      })),
    );
  }

  /** Keep how the calls went. Returns how many events are given up. */
  #settleSync(spec: TriggerSpec, calls: ReadonlyArray<{ queued: QueuedEvent; event: TriggerEvent }>, outcomes: readonly TriggerOutcome[]): number {
    const now = Date.now();
    let givenUp = 0;
    calls.forEach(({ queued, event }, i) => {
      const { status } = outcomes[i]!;
      if (status === "not-run") {
        this.#queue.releaseSync(spec.name, queued, now);
        return;
      }
      if (status === "error" && event.attempt < MAX_TRIGGER_ATTEMPTS) return; // Claimed: it is due again after the backoff.
      if (status === "error") givenUp++;
      this.#queue.settleSync(spec.name, queued, { exists: event.record !== null, now });
    });
    const failure = outcomes.find((outcome) => outcome.status === "error");
    this.#deps.sql.exec(
      "UPDATE _triggers SET last_run_at = ?, last_status = ?, last_error = ? WHERE name = ?",
      new Date(now).toISOString(),
      failure ? "error" : "ok",
      failure ? failure.message.slice(0, MAX_ERROR_LENGTH) : null,
      spec.name,
    );
    return givenUp;
  }

  async #reportFailure(meta: SiteIdentity, auth: AuthContext, spec: TriggerSpec, message: string, givenUp: number): Promise<void> {
    this.#deps.broadcastInvalidation(["schedules"]);
    if (givenUp === 0) return; // It is tried again: the site's logs have it.
    try {
      await this.#deps.emitActivity(meta, auth, {
        kind: "notification",
        title: `Trigger "${spec.name}" gave up on ${givenUp === 1 ? "a document" : `${givenUp} documents`}`,
        body: `env.${spec.bindingName}.${spec.method}() failed ${MAX_TRIGGER_ATTEMPTS} times: ${message}`.slice(0, MAX_ERROR_LENGTH),
        href: `/console/sites/${encodeURIComponent(meta.databaseId)}/bindings`,
        details: { trigger: spec.name, bindingName: spec.bindingName, method: spec.method },
        throttleKey: `trigger:${spec.name}`,
        throttleMs: FAILURE_NOTICE_INTERVAL_MS,
      });
    } catch (err) {
      console.error(`Could not report that trigger '${spec.name}' failed.`, err);
    }
  }

  /* ----------------------------- Times already there ----------------------------- */

  /** Queue the calls that documents written before a time trigger was installed ask for, some at a time. Returns whether more are left. */
  #backfillSync(): boolean {
    let more = false;
    for (const row of this.#rowsSync()) {
      const spec = JSON.parse(row.spec_json) as TriggerSpec;
      if (row.backfill_after === null || !isTimeTrigger(spec)) continue;
      const after = row.backfill_after;
      this.#deps.transactionSync(() => {
        const page = this.#deps.records.pageSync(after, BACKFILL_BATCH);
        const seq = this.#deps.currentSeqSync();
        for (const { record } of page) {
          const at = matchPathTemplate(spec.match, record.path) && dueAt(spec, record);
          if (at !== null) this.#queue.setFoundTimeSync(spec.name, { path: record.path, seq }, at);
        }
        const last = page.length < BACKFILL_BATCH ? null : page.at(-1)!.record.path;
        this.#deps.sql.exec("UPDATE _triggers SET backfill_after = ? WHERE name = ?", last, spec.name);
        more ||= last !== null;
      });
    }
    return more;
  }

  /* ----------------------------- Rows ----------------------------- */

  #rowsSync(): TriggerRow[] {
    return this.#deps.sql.exec<TriggerRow>("SELECT * FROM _triggers ORDER BY name").toArray();
  }

  #specsSync(): TriggerSpec[] {
    return (this.#specs ??= this.#rowsSync().map((row) => JSON.parse(row.spec_json) as TriggerSpec));
  }
}

/** Which documents a trigger concerns, and when: what it owes stands while this stays the same. */
function concerns(spec: TriggerSpec): string {
  return JSON.stringify([spec.match, isTimeTrigger(spec) ? spec.at : null]);
}
