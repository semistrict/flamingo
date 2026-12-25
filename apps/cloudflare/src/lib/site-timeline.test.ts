import { describe, expect, it } from "vitest";
import type { AuditLogEntry, LogEntry } from "@flamingo/protocol";
import {
  auditFeed,
  logFeed,
  mergeFeeds,
  readBackTo,
  serializeTimelineToJson,
  serializeTimelineToNdjson,
} from "./site-timeline.ts";

const at = (minute: number) => Date.UTC(2026, 5, 1, 12, minute);

function log(seq: number, minute: number, details: LogEntry["details"] = {}): LogEntry {
  return {
    seq,
    ts: new Date(at(minute)).toISOString(),
    level: "error",
    source: "site",
    message: "Boom",
    code: null,
    route: "/",
    actor: null,
    details,
  };
}

function audit(id: string, minute: number, details: AuditLogEntry["details"] = {}): AuditLogEntry {
  return {
    id,
    orgId: "org_1",
    siteId: "site_1",
    action: "git.deploy",
    resourceType: "git",
    resourceId: "site_1",
    resourceName: "Bakery",
    actor: { id: "usr_1", type: "user" },
    details,
    createdAt: new Date(at(minute)).toISOString(),
    ts: at(minute),
  };
}

const keys = (...feeds: Parameters<typeof mergeFeeds>[0]) => mergeFeeds(feeds).map((item) => item.key);

describe("mergeFeeds", () => {
  it("puts both logs in one list, newest first, keeping each log's own order", () => {
    expect(keys(logFeed([log(3, 9), log(2, 5), log(1, 5)], false), auditFeed([audit("b", 7), audit("a", 1)], false))).toEqual([
      "log:3",
      "audit:b",
      "log:2",
      "log:1",
      "audit:a",
    ]);
  });

  it("stops where the log read least far back does, until more of it is read", () => {
    const changes = auditFeed([audit("b", 7), audit("a", 1)], false);
    const firstPage = logFeed([log(3, 9), log(2, 5)], true);
    expect(keys(firstPage, changes)).toEqual(["log:3", "audit:b", "log:2"]);
    expect(readBackTo([firstPage, changes])).toBe(at(5));

    const all = logFeed([log(3, 9), log(2, 5), log(1, 3)], false);
    expect(keys(all, changes)).toEqual(["log:3", "audit:b", "log:2", "log:1", "audit:a"]);
    expect(readBackTo([all, changes])).toBe(-Infinity);
  });

  it("has nothing in it without feeds or entries", () => {
    expect(mergeFeeds([])).toEqual([]);
    expect(mergeFeeds([logFeed([], false), auditFeed([], false)])).toEqual([]);
    expect(readBackTo([])).toBe(-Infinity);
  });
});

describe("exporting the timeline", () => {
  const items = mergeFeeds([
    logFeed([log(1, 2, { headers: { authorization: { $secret: "sealed" }, id: "req_1" } })], false),
    auditFeed([audit("a", 1, { token: { $secret: true }, ref: "refs/heads/main" })], false),
  ]);
  const exported = [
    expect.objectContaining({ seq: 1, source: "site", details: { headers: { authorization: "[REDACTED]", id: "req_1" } } }),
    expect.objectContaining({ id: "a", source: "audit", details: { token: "[REDACTED]", ref: "refs/heads/main" } }),
  ];

  it("writes NDJSON, one redacted entry per line", () => {
    const text = serializeTimelineToNdjson(items);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.trimEnd().split("\n").map((line) => JSON.parse(line))).toEqual(exported);
    expect(serializeTimelineToNdjson([])).toBe("");
  });

  it("writes an indented JSON array of redacted entries", () => {
    const text = serializeTimelineToJson(items);
    expect(JSON.parse(text)).toEqual(exported);
    expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2));
    expect(serializeTimelineToJson([])).toBe("[]");
  });
});
