import { describe, expect, it } from "vitest";
import type { AuditLogEntry } from "@flamingo/protocol";
import {
  buildAuditExportFilename,
  resolveAuditDateRange,
  sanitizeAuditEntryForExport,
  serializeAuditEntriesToCsv,
  serializeAuditEntriesToJson,
} from "./audit-export.ts";

function makeAuditEntry(overrides: Partial<AuditLogEntry> = {}): AuditLogEntry {
  return {
    id: "aud_1",
    orgId: "org_1",
    action: "database.create",
    resourceType: "database",
    resourceId: "db_1",
    resourceName: "Main DB",
    actor: {
      id: "usr_1",
      type: "user",
      name: "Alice",
      source: "console",
    },
    details: { folderName: "Prod" },
    createdAt: "2026-06-15T12:30:00.000Z",
    ts: Date.parse("2026-06-15T12:30:00.000Z"),
    ...overrides,
  };
}

describe("resolveAuditDateRange", () => {
  const nowMs = Date.parse("2026-06-15T12:00:00.000Z");

  it("returns empty bounds for all preset", () => {
    expect(resolveAuditDateRange("all", undefined, nowMs)).toEqual({});
  });

  it("resolves rolling 24h, 7d, and 30d presets relative to nowMs", () => {
    expect(resolveAuditDateRange("24h", undefined, nowMs)).toEqual({
      since: "2026-06-14T12:00:00.000Z",
    });
    expect(resolveAuditDateRange("7d", undefined, nowMs)).toEqual({
      since: "2026-06-08T12:00:00.000Z",
    });
    expect(resolveAuditDateRange("30d", undefined, nowMs)).toEqual({
      since: "2026-05-16T12:00:00.000Z",
    });
  });

  it("converts valid custom YYYY-MM-DD dates to UTC start/end of day", () => {
    expect(
      resolveAuditDateRange("custom", {
        sinceDate: "2026-06-01",
        untilDate: "2026-06-15",
      }),
    ).toEqual({
      since: "2026-06-01T00:00:00.000Z",
      until: "2026-06-15T23:59:59.999Z",
    });

    expect(resolveAuditDateRange("custom", { sinceDate: "2026-06-01" })).toEqual({
      since: "2026-06-01T00:00:00.000Z",
    });
    expect(resolveAuditDateRange("custom", { untilDate: "2026-06-15" })).toEqual({
      until: "2026-06-15T23:59:59.999Z",
    });
  });

  it("returns empty bounds for invalid custom dates", () => {
    expect(resolveAuditDateRange("custom", {})).toEqual({});
    expect(
      resolveAuditDateRange("custom", {
        sinceDate: "2026-02-30",
        untilDate: "not-a-date",
      }),
    ).toEqual({});
    expect(
      resolveAuditDateRange("custom", {
        sinceDate: "2026-13-01",
        untilDate: "2026-06-15T12:00:00Z",
      }),
    ).toEqual({});
  });
});

describe("sanitizeAuditEntryForExport", () => {
  it("recursively redacts $secret markers without mutating the source entry", () => {
    const entry = makeAuditEntry({
      databaseId: "db_1",
      actor: {
        id: "usr_1",
        type: "agent",
        name: "Deploy Bot",
        participants: ["usr_1"],
        source: "mcp",
      },
      details: {
        apiKey: { $secret: true },
        token: { $secret: "v1.sealed.ciphertext" },
        nested: {
          headers: { authorization: { $secret: false, hint: "sk_live" } },
          items: [{ $secret: null }, "safe", -42],
        },
      },
    });

    const sanitized = sanitizeAuditEntryForExport(entry);

    expect(sanitized.details).toEqual({
      apiKey: "[REDACTED]",
      token: "[REDACTED]",
      nested: {
        headers: { authorization: "[REDACTED]" },
        items: ["[REDACTED]", "safe", -42],
      },
    });
    expect(sanitized.databaseId).toBe("db_1");

    // Source object and arrays are not mutated.
    expect(entry.details.apiKey).toEqual({ $secret: true });
    expect(entry.details.token).toEqual({ $secret: "v1.sealed.ciphertext" });
    sanitized.actor.participants?.push("usr_2");
    expect(entry.actor.participants).toEqual(["usr_1"]);
  });

  it("handles top-level $secret details safely", () => {
    const entry = makeAuditEntry({ details: { $secret: "raw" } });
    expect(sanitizeAuditEntryForExport(entry).details).toEqual({ redacted: "[REDACTED]" });
  });
});

describe("serializeAuditEntriesToCsv", () => {
  it("returns an empty string when there are no entries", () => {
    expect(serializeAuditEntriesToCsv([])).toBe("");
  });

  it("uses RFC-4180 CRLF, expected headers, redacts secrets, and neutralizes formula injection", () => {
    const entries = [
      makeAuditEntry({
        id: "aud_1",
        resourceName: '=CMD|"calc"!A0',
        actor: {
          id: "usr_1",
          type: "user",
          name: "+Alice, Admin",
          source: "console",
        },
        details: {
          delta: -42,
          note: "hello",
          secret: { $secret: true },
        },
      }),
      makeAuditEntry({
        id: "aud_2",
        action: "agent.register",
        resourceType: "agent",
        resourceId: "@agent-2",
        resourceName: null,
        actor: {
          id: null,
          type: "system",
        },
        details: { count: -3.14 },
      }),
    ];

    const csv = serializeAuditEntriesToCsv(entries);
    const lines = csv.split("\r\n");

    expect(lines).toEqual([
      "id,createdAt,action,resourceType,resourceId,resourceName,actorType,actorId,actorLabel,detailsJson",
      'aud_1,2026-06-15T12:30:00.000Z,database.create,database,db_1,"\'=CMD|""calc""!A0",user,usr_1,"\'+Alice, Admin","{""delta"":-42,""note"":""hello"",""secret"":""[REDACTED]""}"',
      'aud_2,2026-06-15T12:30:00.000Z,agent.register,agent,\'@agent-2,,system,,system,"{""count"":-3.14}"',
    ]);
  });

  it("neutralizes leading -, @, tab, and carriage return strings", () => {
    const csv = serializeAuditEntriesToCsv([
      makeAuditEntry({
        id: "aud_3",
        resourceName: "-1+1",
        actor: { id: "usr_2", type: "user", name: "\t@evil" },
        details: {},
      }),
      makeAuditEntry({
        id: "aud_4",
        resourceName: "\r=SUM(A1)",
        actor: { id: "usr_3", type: "user", name: "@Bob" },
        details: {},
      }),
    ]);

    const lines = csv.split("\r\n");
    expect(lines[1]).toContain(",'-1+1,");
    expect(lines[1]).toContain(",'\t@evil,");
    expect(lines[2]).toContain(',"\'\r=SUM(A1)",');
    expect(lines[2]).toContain(",'@Bob,");
  });
});

describe("serializeAuditEntriesToJson", () => {
  it("pretty-prints sanitized entries as a JSON array", () => {
    const entry = makeAuditEntry({
      details: { secret: { $secret: "v1.sealed" }, ok: true },
    });
    const json = serializeAuditEntriesToJson([entry]);
    const parsed = JSON.parse(json) as AuditLogEntry[];
    expect(json).toBe(JSON.stringify(parsed, null, 2));
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.details).toEqual({ secret: "[REDACTED]", ok: true });
  });
});

describe("buildAuditExportFilename", () => {
  const fixedDate = new Date("2026-06-15T18:45:00.000Z");

  it("builds safe filenames for org and database scopes", () => {
    expect(buildAuditExportFilename("org", "csv", undefined, fixedDate)).toBe(
      "audit-org-2026-06-15.csv",
    );
    expect(buildAuditExportFilename("org", "json", "ignored-db", fixedDate)).toBe(
      "audit-org-2026-06-15.json",
    );
    expect(buildAuditExportFilename("database", "csv", "db_01JXYZ", fixedDate)).toBe(
      "audit-db-db_01JXYZ-2026-06-15.csv",
    );
    expect(buildAuditExportFilename("database", "json", "../prod db!!", fixedDate)).toBe(
      "audit-db-prod-db-2026-06-15.json",
    );
    expect(buildAuditExportFilename("database", "csv", "///", fixedDate)).toBe(
      "audit-db-2026-06-15.csv",
    );
  });
});
