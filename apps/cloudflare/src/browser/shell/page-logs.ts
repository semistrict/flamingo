import { newHttpBatchRpcSession } from "capnweb";
import {
  LOG_LEVELS,
  MAX_PAGE_LOG_BATCH,
  type FlamingoRpcRootApi,
  type PageLogInput,
} from "@flamingo/protocol";

/** How long the shell gathers a page's log entries before sending them. */
const PAGE_LOG_FLUSH_MS = 2_000;

function isPageLogInput(value: unknown): value is PageLogInput {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    LOG_LEVELS.includes(v.level as PageLogInput["level"]) &&
    typeof v.message === "string" &&
    (v.route === undefined || typeof v.route === "string") &&
    (v.stack === undefined || typeof v.stack === "string")
  );
}

/**
 * The page's console output and uncaught errors, sent to the database log in batches (as the
 * viewer, over one HTTP request each); identical consecutive entries are sent once, with a count.
 */
export class PageLogBuffer {
  #entries: PageLogInput[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;
  readonly #orgId: string;
  readonly #databaseId: string;

  constructor(opts: { orgId: string; databaseId: string }) {
    this.#orgId = opts.orgId;
    this.#databaseId = opts.databaseId;
  }

  add(entry: unknown): void {
    if (!isPageLogInput(entry)) return;
    const last = this.#entries.at(-1);
    if (last && last.level === entry.level && last.message === entry.message && last.route === entry.route) {
      last.repeat = (last.repeat ?? 1) + 1;
      return;
    }
    this.#entries.push({ level: entry.level, message: entry.message, route: entry.route, stack: entry.stack });
    if (this.#entries.length >= MAX_PAGE_LOG_BATCH) this.flush();
    else this.#timer ??= setTimeout(() => this.flush(), PAGE_LOG_FLUSH_MS);
  }

  flush(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    const batch = this.#entries.splice(0);
    if (batch.length === 0) return;
    newHttpBatchRpcSession<FlamingoRpcRootApi>(`${location.origin}/rpc`)
      .site({ orgId: this.#orgId, databaseId: this.#databaseId })
      .reportLogs(batch)
      .catch(() => undefined);
  }
}
