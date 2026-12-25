import { useState } from "react";
import { logLevelAtLeast, type LogLevel } from "@flamingo/protocol";
import { ACTION_LABELS, describeSiteChange } from "@/components/audit-log/constants.ts";
import { useAuditLog } from "@/components/audit-log/use-audit-log.ts";
import { auditFeed, logFeed, mergeFeeds, readBackTo, type TimelineSource } from "@/lib/site-timeline.ts";
import { useDebouncedValue } from "@/lib/use-debounced-value.ts";
import { useSiteLog } from "./use-site-log.ts";

export interface TimelineFilter {
  minLevel: LogLevel | "";
  source: TimelineSource | "";
  search: string;
}

interface UseSiteTimelineOptions {
  siteId: string;
  /** Owners see the site's log and its audit log, others only the audit log. */
  isOwner: boolean;
  live: boolean;
  auditLiveVersion: number;
}

/** The site changes of the audit log that mention `search`. */
function searchFeed(feed: ReturnType<typeof auditFeed>, search: string): ReturnType<typeof auditFeed> {
  if (!search) return feed;
  const needle = search.toLowerCase();
  return {
    ...feed,
    entries: feed.entries.filter(
      ({ entry, kind }) =>
        kind === "audit" &&
        `${ACTION_LABELS[entry.action] ?? entry.action} ${describeSiteChange(entry)}`.toLowerCase().includes(needle),
    ),
  };
}

/** A site's log and its audit log, read and filtered as one. */
export function useSiteTimeline({ siteId, isOwner, live, auditLiveVersion }: UseSiteTimelineOptions) {
  const [filter, setFilter] = useState<TimelineFilter>({ minLevel: "", source: "", search: "" });
  const { minLevel } = filter;
  const search = useDebouncedValue(filter.search.trim());
  const source = isOwner ? filter.source : "audit";
  const auditOnly = source === "audit";
  // Audit events have no level: they count as `info`.
  const showsAudit = auditOnly || (source === "" && (!minLevel || logLevelAtLeast("info", minLevel)));

  const log = useSiteLog({ siteId, enabled: !auditOnly, live, minLevel, source: auditOnly ? "" : source, search });
  const audit = useAuditLog({ siteId, liveVersion: live ? auditLiveVersion : 0 });

  const auditEntries = searchFeed(auditFeed(audit.entries, audit.hasOlder), search);
  const logEntries = logFeed(log.entries, log.hasOlder);

  const shown = [
    ...(auditOnly ? [] : [{ ...log, feed: logEntries }]),
    ...(showsAudit ? [{ ...audit, feed: auditEntries }] : []),
  ];
  const feeds = shown.map(({ feed }) => feed);
  const end = readBackTo(feeds);

  function updateFilter(change: Partial<TimelineFilter>) {
    const next = { ...filter, ...change };
    // The controls for these are only there with, and without, the audit log on its own.
    if (next.source === "audit") next.minLevel = "";
    else audit.filters.reset();
    setFilter(next);
  }

  return {
    entries: mergeFeeds(feeds),
    loading: shown.some(({ loading }) => loading),
    errors: shown.flatMap(({ error }) => error ?? []),
    hasOlder: end > -Infinity,
    loadingOlder: shown.some(({ loadingOlder }) => loadingOlder),
    /** Reads on in whichever log the timeline ends for. */
    loadOlder() {
      for (const { feed, loadOlder } of shown) if (feed.readBackTo === end) loadOlder();
    },
    filter,
    updateFilter,
    filtered: Boolean(minLevel || (isOwner && source) || search || (auditOnly && audit.filters.active)),
    auditOnly,
    auditFilters: audit.filters,
  };
}
