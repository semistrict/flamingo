import { describe, expect, it } from "vitest";
import type { LogEntry } from "@flamingo/protocol";
import {
  buildLogsExportFilename,
  sanitizeLogEntryForExport,
  serializeLogsToJson,
  serializeLogsToNdjson,
  summarizeLogLevels,
} from "../src/lib/logs-export.ts";

function makeLogEntry(overrides: Partial<LogEntry> = {}): LogEntry {
  return {
    seq: 1,
    ts: "2026-06-01T12:00:00.000Z",
    level: "info",
    source: "request",
    route: "/records/tasks",
    code: null,
    message: "Request handled",
    actor: {
      id: "usr_1",
      type: "user",
      name: "Alice",
      participants: ["usr_1"],
    },
    details: {},
    ...overrides,
  };
}

describe("summarizeLogLevels", () => {
  it("returns zero counts for an empty list", () => {
    expect(summarizeLogLevels([])).toEqual({
      error: 0,
      warn: 0,
      info: 0,
      debug: 0,
      total: 0,
    });
  });

  it("counts entries across all severity levels", () => {
    const entries = [
      makeLogEntry({ seq: 1, level: "error" }),
      makeLogEntry({ seq: 2, level: "warn" }),
      makeLogEntry({ seq: 3, level: "error" }),
      makeLogEntry({ seq: 4, level: "info" }),
      makeLogEntry({ seq: 5, level: "debug" }),
      makeLogEntry({ seq: 6, level: "warn" }),
      makeLogEntry({ seq: 7, level: "warn" }),
    ];

    expect(summarizeLogLevels(entries)).toEqual({
      error: 2,
      warn: 3,
      info: 1,
      debug: 1,
      total: 7,
    });
  });
});

describe("sanitizeLogEntryForExport", () => {
  it("recursively redacts $secret markers in details without mutating the original entry", () => {
    const entry = makeLogEntry({
      seq: 42,
      level: "error",
      source: "api",
      code: "UPSTREAM_502",
      message: "Outside API call failed",
      details: {
        status: 502,
        headers: {
          authorization: { $secret: "v1.sealed.token" },
          apiKey: { $secret: true, hint: "…f3a9" },
          "x-request-id": "req_123",
        },
        payload: [
          "ok",
          { nestedSecret: { $secret: "raw-value" }, ok: true },
          [{ $secret: false, leaked: "nope" }, 99],
        ],
        nullSecret: { $secret: null },
      },
    });

    const sanitized = sanitizeLogEntryForExport(entry);

    expect(sanitized).toEqual({
      seq: 42,
      ts: "2026-06-01T12:00:00.000Z",
      level: "error",
      source: "api",
      route: "/records/tasks",
      code: "UPSTREAM_502",
      message: "Outside API call failed",
      actor: {
        id: "usr_1",
        type: "user",
        name: "Alice",
        participants: ["usr_1"],
      },
      details: {
        status: 502,
        headers: {
          authorization: "[REDACTED]",
          apiKey: "[REDACTED]",
          "x-request-id": "req_123",
        },
        payload: ["ok", { nestedSecret: "[REDACTED]", ok: true }, ["[REDACTED]", 99]],
        nullSecret: "[REDACTED]",
      },
    });

    // Original object and nested arrays are untouched.
    expect(entry.details.headers).toEqual({
      authorization: { $secret: "v1.sealed.token" },
      apiKey: { $secret: true, hint: "…f3a9" },
      "x-request-id": "req_123",
    });
    sanitized.actor?.participants?.push("usr_2");
    expect(entry.actor?.participants).toEqual(["usr_1"]);
  });

  it("handles null actor and top-level $secret details safely", () => {
    const entry = makeLogEntry({
      actor: null,
      details: { $secret: "top-level-secret" },
    });

    const sanitized = sanitizeLogEntryForExport(entry);
    expect(sanitized.actor).toBeNull();
    expect(sanitized.details).toEqual({ redacted: "[REDACTED]" });
  });
});

describe("serializeLogsToNdjson", () => {
  it("returns an empty string for an empty entry list", () => {
    expect(serializeLogsToNdjson([])).toBe("");
  });

  it("serializes each entry as one sanitized JSON object per line with a trailing newline", () => {
    const entries = [
      makeLogEntry({
        seq: 10,
        level: "warn",
        message: "Slow query",
        details: { ms: 420, token: { $secret: true } },
      }),
      makeLogEntry({
        seq: 9,
        level: "error",
        source: "code",
        route: "BINDING_A",
        code: "CODE_ERROR",
        message: "Boom",
        actor: null,
        details: { env: { key: { $secret: "sealed" } } },
      }),
    ];

    const ndjson = serializeLogsToNdjson(entries);
    expect(ndjson.endsWith("\n")).toBe(true);
    const lines = ndjson.slice(0, -1).split("\n");

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({
      seq: 10,
      ts: "2026-06-01T12:00:00.000Z",
      level: "warn",
      source: "request",
      route: "/records/tasks",
      code: null,
      message: "Slow query",
      actor: {
        id: "usr_1",
        type: "user",
        name: "Alice",
        participants: ["usr_1"],
      },
      details: { ms: 420, token: "[REDACTED]" },
    });
    expect(JSON.parse(lines[1]!)).toEqual({
      seq: 9,
      ts: "2026-06-01T12:00:00.000Z",
      level: "error",
      source: "code",
      route: "BINDING_A",
      code: "CODE_ERROR",
      message: "Boom",
      actor: null,
      details: { env: { key: "[REDACTED]" } },
    });
  });
});

describe("serializeLogsToJson", () => {
  it("serializes an empty list as a JSON array", () => {
    expect(serializeLogsToJson([])).toBe("[]");
  });

  it("pretty-prints sanitized log entries with 2-space indentation", () => {
    const entries = [
      makeLogEntry({
        seq: 3,
        level: "error",
        code: "RULE_DENIED",
        message: "Denied write",
        details: {
          secret: { $secret: true },
          nested: [{ apiKey: { $secret: "v1.ciphertext" } }],
        },
      }),
    ];

    expect(serializeLogsToJson(entries)).toBe(
      JSON.stringify(
        [
          {
            seq: 3,
            ts: "2026-06-01T12:00:00.000Z",
            level: "error",
            source: "request",
            route: "/records/tasks",
            code: "RULE_DENIED",
            message: "Denied write",
            actor: {
              id: "usr_1",
              type: "user",
              name: "Alice",
              participants: ["usr_1"],
            },
            details: {
              secret: "[REDACTED]",
              nested: [{ apiKey: "[REDACTED]" }],
            },
          },
        ],
        null,
        2,
      ),
    );
  });
});

describe("buildLogsExportFilename", () => {
  it("produces filesystem-safe filenames with logs- prefix and falls back when empty", () => {
    expect(buildLogsExportFilename("db_01JXYZ", "ndjson")).toBe("logs-db_01JXYZ.ndjson");
    expect(buildLogsExportFilename("prod-analytics", "json")).toBe("logs-prod-analytics.json");
    expect(buildLogsExportFilename("  /my db!! /  ", "ndjson")).toBe("logs-my-db.ndjson");
    expect(buildLogsExportFilename("../secret/db", "json")).toBe("logs-secret-db.json");
    expect(buildLogsExportFilename("", "ndjson")).toBe("logs.ndjson");
    expect(buildLogsExportFilename("///---___", "json")).toBe("logs.json");
  });
});
