import { describe, expect, it } from "vitest";
import type { RecordEnvelope } from "@flamingo/protocol";
import {
  buildExportFilename,
  escapeCsvCell,
  sanitizeValueForExport,
  serializeRecordsToCsv,
  serializeRecordsToJson,
} from "../src/lib/records-export.ts";

function makeRecord(overrides: Partial<RecordEnvelope> = {}): RecordEnvelope {
  return {
    id: "rec_1",
    path: "tasks/rec_1",
    collection: "tasks",
    version: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ownerId: "usr_1",
    sessionId: null,
    createdBy: null,
    updatedBy: null,
    data: {},
    ...overrides,
  };
}

describe("sanitizeValueForExport", () => {
  it("replaces $secret: true and $secret: string markers with [REDACTED] recursively", () => {
    const input = {
      title: "Webhook",
      count: 42,
      active: true,
      note: null,
      apiKey: { $secret: true },
      token: { $secret: "v1.sealed.ciphertext" },
      nested: {
        oauth: {
          clientSecret: { $secret: true, hint: "sk_live" },
          publicId: "pub_123",
        },
        list: ["ok", { $secret: "raw-secret" }, [{ $secret: true }, 7]],
      },
      nonSecretFlag: { $secret: false, label: "visible" },
    };

    const sanitized = sanitizeValueForExport(input);

    expect(sanitized).toEqual({
      title: "Webhook",
      count: 42,
      active: true,
      note: null,
      apiKey: "[REDACTED]",
      token: "[REDACTED]",
      nested: {
        oauth: {
          clientSecret: "[REDACTED]",
          publicId: "pub_123",
        },
        list: ["ok", "[REDACTED]", ["[REDACTED]", 7]],
      },
      nonSecretFlag: "[REDACTED]",
    });

    // Original object is not mutated.
    expect(input.apiKey).toEqual({ $secret: true });
    expect(input.nested.list[1]).toEqual({ $secret: "raw-secret" });
  });

  it("redacts a top-level secret marker and preserves primitives", () => {
    expect(sanitizeValueForExport({ $secret: true })).toBe("[REDACTED]");
    expect(sanitizeValueForExport({ $secret: "sealed" })).toBe("[REDACTED]");
    expect(sanitizeValueForExport("hello")).toBe("hello");
    expect(sanitizeValueForExport(-12.5)).toBe(-12.5);
    expect(sanitizeValueForExport(false)).toBe(false);
    expect(sanitizeValueForExport(null)).toBeNull();
    expect(sanitizeValueForExport(undefined)).toBeUndefined();
  });

  it("fails closed for any object containing a $secret key", () => {
    expect(sanitizeValueForExport({ $secret: 123 })).toBe("[REDACTED]");
    expect(sanitizeValueForExport({ $secret: null })).toBe("[REDACTED]");
    expect(sanitizeValueForExport({ $secret: false, label: "hidden" })).toBe("[REDACTED]");
  });
});

describe("escapeCsvCell", () => {
  it("formats nullish and ordinary scalar values", () => {
    expect(escapeCsvCell(null)).toBe("");
    expect(escapeCsvCell(undefined)).toBe("");
    expect(escapeCsvCell("plain")).toBe("plain");
    expect(escapeCsvCell(true)).toBe("true");
    expect(escapeCsvCell(0)).toBe("0");
  });

  it("does not prefix negative numbers", () => {
    expect(escapeCsvCell(-42)).toBe("-42");
    expect(escapeCsvCell(-3.14)).toBe("-3.14");
  });

  it("quotes cells with commas, quotes, or newlines per RFC-4180", () => {
    expect(escapeCsvCell("a, b")).toBe('"a, b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(escapeCsvCell("line1\r\nline2")).toBe('"line1\r\nline2"');
  });

  it("neutralizes spreadsheet formula injection prefixes on strings", () => {
    expect(escapeCsvCell("=SUM(A1:A5)")).toBe("'=SUM(A1:A5)");
    expect(escapeCsvCell("+cmd|' /C calc'!A0")).toBe("'+cmd|' /C calc'!A0");
    expect(escapeCsvCell("-1+1")).toBe("'-1+1");
    expect(escapeCsvCell("@SUM(1+1)")).toBe("'@SUM(1+1)");
    expect(escapeCsvCell("\t=1+1")).toBe("'\t=1+1");
    expect(escapeCsvCell("\r=1+1")).toBe('"\'\r=1+1"');
    expect(escapeCsvCell("  =SUM(A1)")).toBe("'  =SUM(A1)");
    expect(escapeCsvCell("\n=SUM(A1)")).toBe('"\'\n=SUM(A1)"');
    expect(escapeCsvCell("\u00a0=CMD()")).toBe("'\u00a0=CMD()");
    expect(escapeCsvCell("\u3000=CMD()")).toBe("'\u3000=CMD()");
    expect(escapeCsvCell('=HYPERLINK("https://evil.example","click")')).toBe(
      '"\'=HYPERLINK(""https://evil.example"",""click"")"',
    );
  });

  it("serializes objects and arrays as quoted JSON", () => {
    expect(escapeCsvCell({ a: 1, b: "x" })).toBe('"{""a"":1,""b"":""x""}"');
    expect(escapeCsvCell(["one", "two"])).toBe('"[""one"",""two""]"');
  });
});

describe("serializeRecordsToCsv", () => {
  it("returns an empty string for an empty record list", () => {
    expect(serializeRecordsToCsv([])).toBe("");
  });

  it("produces deterministic sorted union headers, RFC-4180 CRLF lines, and redacts secrets", () => {
    const records = [
      makeRecord({
        id: "t2",
        path: "tasks/t2",
        version: 3,
        data: {
          zeta: -10,
          alpha: "hello, world",
          meta: { priority: 1 },
          secret: { $secret: true },
        },
      }),
      makeRecord({
        id: "t1",
        path: "tasks/t1",
        version: 1,
        data: {
          beta: "=1+1",
          secret: { $secret: "v1.sealed" },
        },
      }),
    ];

    const csv = serializeRecordsToCsv(records);
    const lines = csv.split("\r\n");

    expect(lines).toEqual([
      "id,alpha,beta,meta,secret,zeta,version,createdAt,updatedAt",
      't2,"hello, world",,"{""priority"":1}",[REDACTED],-10,3,2026-01-01T00:00:00.000Z,2026-01-02T00:00:00.000Z',
      "t1,,'=1+1,,[REDACTED],,1,2026-01-01T00:00:00.000Z,2026-01-02T00:00:00.000Z",
    ]);
  });

  it("prefixes data fields colliding with reserved metadata headers with data.", () => {
    const records = [
      makeRecord({
        id: "doc_1",
        version: 5,
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-02T00:00:00.000Z",
        data: {
          id: "external-id-99",
          version: "v2.0",
          createdAt: "custom-created",
          updatedAt: "custom-updated",
          title: "Item",
        },
      }),
    ];

    const lines = serializeRecordsToCsv(records).split("\r\n");

    expect(lines).toEqual([
      "id,data.createdAt,data.id,title,data.updatedAt,data.version,version,createdAt,updatedAt",
      "doc_1,custom-created,external-id-99,Item,custom-updated,v2.0,5,2026-03-01T00:00:00.000Z,2026-03-02T00:00:00.000Z",
    ]);
  });

  it("disambiguates simultaneous id and data.id keys with zero duplicate headers", () => {
    const records = [
      makeRecord({
        id: "doc_1",
        version: 1,
        data: {
          id: "external-id",
          "data.id": "nested-external-id",
        },
      }),
    ];

    const lines = serializeRecordsToCsv(records).split("\r\n");
    const headers = lines[0]?.split(",") ?? [];

    expect(headers).toEqual(["id", "data.id", "data.data.id", "version", "createdAt", "updatedAt"]);
    expect(new Set(headers).size).toBe(headers.length);
    expect(lines[1]).toBe(
      "doc_1,nested-external-id,external-id,1,2026-01-01T00:00:00.000Z,2026-01-02T00:00:00.000Z",
    );
  });

  it("supports inspector records supplying dataJson", () => {
    const csv = serializeRecordsToCsv([
      {
        id: "r1",
        path: "items/r1",
        version: 2,
        createdAt: "2026-04-01T00:00:00.000Z",
        updatedAt: "2026-04-02T00:00:00.000Z",
        dataJson: JSON.stringify({ name: "Widget", key: { $secret: true } }),
      },
    ]);

    expect(csv).toBe(
      "id,key,name,version,createdAt,updatedAt\r\nr1,[REDACTED],Widget,2,2026-04-01T00:00:00.000Z,2026-04-02T00:00:00.000Z",
    );
  });
});

describe("serializeRecordsToJson", () => {
  it("pretty-prints records with canonical metadata and redacted secrets", () => {
    const records = [
      makeRecord({
        id: "rec_1",
        path: "secrets/rec_1",
        version: 4,
        createdAt: "2026-05-01T00:00:00.000Z",
        updatedAt: "2026-05-02T00:00:00.000Z",
        data: {
          label: "Prod",
          token: { $secret: true },
          nested: { key: { $secret: "v1.ciphertext" }, ok: true },
        },
      }),
    ];

    const json = serializeRecordsToJson(records);
    expect(json).toBe(
      JSON.stringify(
        [
          {
            id: "rec_1",
            path: "secrets/rec_1",
            version: 4,
            createdAt: "2026-05-01T00:00:00.000Z",
            updatedAt: "2026-05-02T00:00:00.000Z",
            data: {
              label: "Prod",
              token: "[REDACTED]",
              nested: { key: "[REDACTED]", ok: true },
            },
          },
        ],
        null,
        2,
      ),
    );
  });
});

describe("buildExportFilename", () => {
  it("sanitizes collection paths and falls back to records", () => {
    expect(buildExportFilename("tasks", "csv")).toBe("tasks.csv");
    expect(buildExportFilename("users/notes", "json")).toBe("users-notes.json");
    expect(buildExportFilename("users/u1/posts", "csv")).toBe("users-u1-posts.csv");
    expect(buildExportFilename("flamingo:pages", "json")).toBe("flamingo-pages.json");
    expect(buildExportFilename("  /my collection!! /  ", "csv")).toBe("my-collection.csv");
    expect(buildExportFilename("", "csv")).toBe("records.csv");
    expect(buildExportFilename("///", "json")).toBe("records.json");
  });
});
