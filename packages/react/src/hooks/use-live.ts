import { useState } from "react";
import { authorError } from "../author-error.ts";
import { contentKey } from "./content-key.ts";
import { LiveQueries, type LiveOptions, type LiveResult, type LiveSource } from "./live-queries.ts";
import { useOpened } from "./use-opened.ts";
import { useSite } from "./use-site.ts";

/**
 * The records of a collection, as they are now and as they change:
 * `const tasks = useLive("tasks", { where: { done: { $eq: false } }, limit: 50 })`. Options may be
 * written inline: they are compared by content. `null` for the collection follows nothing, for a page
 * that does not know yet which one (`useLive(issue ? `issues/${issue.id}/comments` : null)`).
 */
export function useLive<T extends object = Record<string, unknown>>(collection: string | null, options?: LiveOptions): LiveResult<T> {
  if (collection !== null && (typeof collection !== "string" || !collection)) {
    throw authorError(`useLive() takes the path of a collection, such as "tasks", or null to wait until there is one. It got ${JSON.stringify(collection) ?? "undefined"}.`);
  }
  return useLiveQueries<T>(collection === null ? [] : [{ ...options, collection }]);
}

/** Several live queries as one: `records` holds those of the first, then of the second, and so on. The list may change. */
export function useLiveAll<T extends object = Record<string, unknown>>(queries: readonly LiveSource[]): LiveResult<T> {
  return useLiveQueries<T>(queries);
}

function useLiveQueries<T extends object>(sources: readonly LiveSource[]): LiveResult<T> {
  const { db } = useSite();
  const [held, hold] = useState(() => new LiveQueries(db, sources));
  let queries = held;
  if (held.key !== contentKey(sources)) {
    queries = new LiveQueries(db, sources, held);
    hold(queries);
  }
  return useOpened(queries) as unknown as LiveResult<T>;
}
