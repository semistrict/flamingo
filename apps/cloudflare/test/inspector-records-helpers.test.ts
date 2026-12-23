import { describe, expect, it } from "vitest";
import type { AuthContext } from "@flamingo/protocol";
import {
  extractRefCollection,
  formatFieldFilter,
  inferQuickFilterFacets,
  isFlamingoMarkerObject,
  sanitizeRecordDataForDuplicate,
  type InspectorRecordItem,
} from "../src/lib/inspector-records.ts";
import type { DatabaseDO } from "../src/dos/database-do.ts";
import { queryInspectorRecordsPage } from "../src/server/inspector-query.ts";

const TEST_AUTH: AuthContext = {
  orgId: "org_test",
  principalType: "user",
  uid: "usr_test",
  issuer: null,
  member: null,
  siteRoles: ["owner"],
  agent: null,
  session: null,
  claims: {},
  scopes: [],
};

function makeRecord(
  id: string,
  data: Record<string, unknown>,
  overrides: Partial<InspectorRecordItem> = {},
): InspectorRecordItem {
  return {
    id,
    path: `tasks/${id}`,
    collection: "tasks",
    version: 1,
    dataJson: JSON.stringify(data),
    preview: "",
    route: null,
    ownerId: null,
    sessionId: null,
    createdByLabel: null,
    updatedByLabel: null,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * Exercise the real unexported `parseFieldEqualitySearch` inside `inspector-query.ts`
 * by passing a stub `DatabaseDO` to `queryInspectorRecordsPage` and capturing `where`.
 */
async function parseViaInspectorQuery(
  expr: string,
): Promise<{ field: string; value: unknown } | null> {
  let captured: { field: string; value: unknown } | null = null;
  const emptyResponse = { records: [], nextCursor: null, explain: undefined };
  const stub = {
    async queryRecords(_auth: AuthContext, input: { where?: Record<string, { $eq?: unknown }> }) {
      const entries = Object.entries(input.where ?? {});
      if (entries.length === 1) {
        const [field, cond] = entries[0]!;
        captured = { field, value: cond.$eq };
      }
      return emptyResponse;
    },
    async searchRecords() {
      captured = null;
      return emptyResponse;
    },
  } as unknown as DurableObjectStub<DatabaseDO>;

  await queryInspectorRecordsPage(TEST_AUTH, stub, "tasks", { search: expr });
  return captured;
}

describe("formatFieldFilter", () => {
  it("formats plain strings, numbers, and booleans that round-trip through parseFieldEqualitySearch", async () => {
    const cases: Array<{ field: string; value: string | number | boolean; expected: string }> = [
      { field: "status", value: "open", expected: "status==open" },
      { field: "meta.stage", value: "qa_ready", expected: "meta.stage==qa_ready" },
      { field: "count", value: 0, expected: "count==0" },
      { field: "count", value: 42, expected: "count==42" },
      { field: "score", value: -3.5, expected: "score==-3.5" },
      { field: "archived", value: true, expected: "archived==true" },
      { field: "archived", value: false, expected: "archived==false" },
    ];

    for (const c of cases) {
      const formatted = formatFieldFilter(c.field, c.value);
      expect(formatted).toBe(c.expected);
      expect(await parseViaInspectorQuery(formatted!)).toEqual({
        field: c.field,
        value: c.value,
      });
    }
  });

  it("quotes strings with spaces, outer whitespace, empty text, or literal-like values", async () => {
    const cases: Array<{ value: string; expected: string }> = [
      { value: "in progress", expected: 'status=="in progress"' },
      { value: " lead", expected: 'status==" lead"' },
      { value: "trail ", expected: 'status=="trail "' },
      { value: "true", expected: 'status=="true"' },
      { value: "false", expected: 'status=="false"' },
      { value: "null", expected: 'status=="null"' },
      { value: "42", expected: 'status=="42"' },
      { value: "-3.14", expected: 'status=="-3.14"' },
      { value: "it's open", expected: 'status=="it\'s open"' },
      { value: 'say "hi"', expected: 'status==\'say "hi"\'' },
      { value: '"quoted"', expected: 'status==\'"quoted"\'' },
    ];

    for (const c of cases) {
      const formatted = formatFieldFilter("status", c.value);
      expect(formatted).toBe(c.expected);
      expect(await parseViaInspectorQuery(formatted!)).toEqual({
        field: "status",
        value: c.value,
      });
    }
  });

  it("quotes empty string as double-quoted empty literal", () => {
    expect(formatFieldFilter("label", "")).toBe('label==""');
  });

  it("returns null for null, non-scalar values, non-finite numbers, mixed quotes, long/multiline strings, and invalid field names", () => {
    expect(formatFieldFilter("status", null)).toBeNull();
    expect(formatFieldFilter("status", undefined)).toBeNull();
    expect(formatFieldFilter("meta", { nested: true })).toBeNull();
    expect(formatFieldFilter("tags", ["a", "b"])).toBeNull();
    expect(formatFieldFilter("score", Number.NaN)).toBeNull();
    expect(formatFieldFilter("score", Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatFieldFilter("score", Number.NEGATIVE_INFINITY)).toBeNull();
    expect(formatFieldFilter("note", 'both " and \'')).toBeNull();
    expect(formatFieldFilter("note", "line1\nline2")).toBeNull();
    expect(formatFieldFilter("note", "line1\rline2")).toBeNull();
    expect(formatFieldFilter("note", "a".repeat(161))).toBeNull();
    expect(formatFieldFilter("", "open")).toBeNull();
    expect(formatFieldFilter("1field", "open")).toBeNull();
    expect(formatFieldFilter("bad-field", "open")).toBeNull();
    expect(formatFieldFilter("has space", "open")).toBeNull();
  });
});

describe("inferQuickFilterFacets", () => {
  it("returns no facets for empty, single-record, or mostly invalid JSON collections", () => {
    expect(inferQuickFilterFacets([])).toEqual([]);
    expect(inferQuickFilterFacets([makeRecord("r1", { status: "open" })])).toEqual([]);
    expect(
      inferQuickFilterFacets([
        makeRecord("r1", { status: "open" }),
        makeRecord("r2", {}, { dataJson: "{not valid json" }),
      ]),
    ).toEqual([]);
    expect(
      inferQuickFilterFacets([
        makeRecord("r1", {}, { dataJson: "[1, 2, 3]" }),
        makeRecord("r2", {}, { dataJson: "null" }),
      ]),
    ).toEqual([]);
  });

  it("infers up to 3 low-cardinality scalar facets in deterministic preferred order", () => {
    const records = [
      makeRecord("r1", { status: "open", priority: "high", archived: false, kind: "bug", region: "us" }),
      makeRecord("r2", { status: "open", priority: "low", archived: false, kind: "feat", region: "eu" }),
      makeRecord("r3", { status: "done", priority: "high", archived: true, kind: "bug", region: "us" }),
      makeRecord("r4", { status: "done", priority: "medium", archived: false, kind: "feat", region: "eu" }),
      makeRecord("r5", { status: "open", priority: "high", archived: true, kind: "chore", region: "us" }),
    ];

    const facets = inferQuickFilterFacets(records);
    expect(facets).toHaveLength(3);
    // All 4 preferred fields have total=5; fewer chips wins (archived/status: 2, kind/priority: 3), then alpha.
    expect(facets.map((f) => f.field)).toEqual(["archived", "status", "kind"]);
    expect(facets[0]).toEqual({
      field: "archived",
      chips: [
        { label: "false", expr: "archived==false", count: 3 },
        { label: "true", expr: "archived==true", count: 2 },
      ],
    });
    expect(facets[1]).toEqual({
      field: "status",
      chips: [
        { label: "open", expr: "status==open", count: 3 },
        { label: "done", expr: "status==done", count: 2 },
      ],
    });
    expect(facets[2]).toEqual({
      field: "kind",
      chips: [
        { label: "bug", expr: "kind==bug", count: 2 },
        { label: "feat", expr: "kind==feat", count: 2 },
        { label: "chore", expr: "kind==chore", count: 1 },
      ],
    });

    // When `kind` is absent, `priority` is included as the 3rd facet with chips sorted by count desc then label.
    const withoutKind = records.map((r) => {
      const data = JSON.parse(r.dataJson) as Record<string, unknown>;
      delete data.kind;
      return { ...r, dataJson: JSON.stringify(data) };
    });
    const priorityFacets = inferQuickFilterFacets(withoutKind);
    expect(priorityFacets.map((f) => f.field)).toEqual(["archived", "status", "priority"]);
    expect(priorityFacets[2]).toEqual({
      field: "priority",
      chips: [
        { label: "high", expr: "priority==high", count: 3 },
        { label: "low", expr: "priority==low", count: 1 },
        { label: "medium", expr: "priority==medium", count: 1 },
      ],
    });
  });

  it("prefers curated facet fields over higher-coverage non-preferred fields and caps chips at 4", () => {
    const records = [
      makeRecord("r1", { status: "a", bucket: "b1" }),
      makeRecord("r2", { status: "b", bucket: "b2" }),
      makeRecord("r3", { status: "c", bucket: "b3" }),
      makeRecord("r4", { status: "d", bucket: "b4" }),
      makeRecord("r5", { status: "e", bucket: "b5" }),
      makeRecord("r6", { status: "a", bucket: "b1" }),
    ];

    const facets = inferQuickFilterFacets(records);
    expect(facets.map((f) => f.field)).toEqual(["status", "bucket"]);
    expect(facets[0]!.chips).toHaveLength(4);
    expect(facets[0]!.chips[0]).toEqual({ label: "a", expr: "status==a", count: 2 });
    expect(facets[0]!.chips.slice(1).map((c) => c.label)).toEqual(["b", "c", "d"]);
  });

  it("skips excluded, unique, uniform, high-cardinality, long, multiline, URL, ISO date, and nested fields", () => {
    const longString = "x".repeat(29);
    const records = [
      makeRecord("r1", {
        id: "dup-a",
        title: "Alpha",
        createdAt: "2026-01-01",
        uniqueVal: "u1",
        constantVal: "same",
        tooMany: "v1",
        longField: longString,
        multiLine: "a\nb",
        link: "https://example.com/1",
        when: "2026-12-19T05:00:00Z",
        meta: { role: "admin" },
        "bad-key": "x",
        status: "open",
      }),
      makeRecord("r2", {
        id: "dup-b",
        title: "Beta",
        createdAt: "2026-01-02",
        uniqueVal: "u2",
        constantVal: "same",
        tooMany: "v2",
        longField: `${longString}y`,
        multiLine: "c\nd",
        link: "https://example.com/2",
        when: "2026-12-19T06:00:00Z",
        meta: { role: "viewer" },
        "bad-key": "y",
        status: "closed",
      }),
      makeRecord("r3", {
        id: "dup-a",
        title: "Alpha",
        createdAt: "2026-01-01",
        uniqueVal: "u3",
        constantVal: "same",
        tooMany: "v3",
        longField: longString,
        multiLine: "a\nb",
        link: "https://example.com/1",
        when: "2026-12-19T05:00:00Z",
        meta: { role: "admin" },
        "bad-key": "x",
        status: "open",
      }),
      makeRecord("r4", {
        id: "dup-b",
        title: "Beta",
        createdAt: "2026-01-02",
        uniqueVal: "u4",
        constantVal: "same",
        tooMany: "v4",
        longField: `${longString}y`,
        multiLine: "c\nd",
        link: "https://example.com/2",
        when: "2026-12-19T06:00:00Z",
        meta: { role: "viewer" },
        "bad-key": "y",
        status: "closed",
      }),
      makeRecord("r5", {
        id: "dup-a",
        title: "Alpha",
        createdAt: "2026-01-01",
        uniqueVal: "u5",
        constantVal: "same",
        tooMany: "v5",
        longField: longString,
        multiLine: "a\nb",
        link: "https://example.com/1",
        when: "2026-12-19T05:00:00Z",
        meta: { role: "admin" },
        "bad-key": "x",
        status: "open",
      }),
      makeRecord("r6", {
        id: "dup-b",
        title: "Beta",
        createdAt: "2026-01-02",
        uniqueVal: "u6",
        constantVal: "same",
        tooMany: "v6",
        longField: `${longString}y`,
        multiLine: "c\nd",
        link: "https://example.com/2",
        when: "2026-12-19T06:00:00Z",
        meta: { role: "viewer" },
        "bad-key": "y",
        status: "closed",
      }),
    ];

    // Add a 7th record with v1 so `tooMany` isn't skipped solely for distinct === total,
    // verifying the distinct > 5 cap itself rejects it.
    records.push(
      makeRecord("r7", {
        tooMany: "v1",
        status: "open",
      }),
    );

    const facets = inferQuickFilterFacets(records);
    expect(facets.map((f) => f.field)).toEqual(["status"]);
  });

  it("enforces the 40% minimum coverage threshold across parsed records", () => {
    const records = [
      makeRecord("r1", { status: "open", rare: "a" }),
      makeRecord("r2", { status: "closed", rare: "b" }),
      makeRecord("r3", { status: "open", rare: "a" }),
      makeRecord("r4", { status: "closed" }),
      makeRecord("r5", { status: "open" }),
      makeRecord("r6", { status: "closed" }),
      makeRecord("r7", { status: "open" }),
      makeRecord("r8", { status: "closed" }),
    ];

    // parsedCount = 8 -> minCoverage = ceil(3.2) = 4, so `rare` (total 3) is omitted.
    expect(inferQuickFilterFacets(records).map((f) => f.field)).toEqual(["status"]);
  });
});

describe("isFlamingoMarkerObject", () => {
  it("detects supported Flamingo marker objects", () => {
    expect(isFlamingoMarkerObject({ $ref: "users/u1" })).toBe(true);
    expect(isFlamingoMarkerObject({ $asset: "ast_123" })).toBe(true);
    expect(isFlamingoMarkerObject({ $ts: "2026-12-19T00:00:00.000Z" })).toBe(true);
    expect(isFlamingoMarkerObject({ $siteRef: "db_123", name: "Main" })).toBe(true);
    expect(isFlamingoMarkerObject({ $secret: true })).toBe(true);
  });

  it("rejects plain objects, primitives, arrays, null, and malformed marker values", () => {
    expect(isFlamingoMarkerObject({ name: "Ada" })).toBe(false);
    expect(isFlamingoMarkerObject({})).toBe(false);
    expect(isFlamingoMarkerObject(null)).toBe(false);
    expect(isFlamingoMarkerObject(undefined)).toBe(false);
    expect(isFlamingoMarkerObject("users/u1")).toBe(false);
    expect(isFlamingoMarkerObject(42)).toBe(false);
    expect(isFlamingoMarkerObject(true)).toBe(false);
    expect(isFlamingoMarkerObject([{ $ref: "users/u1" }])).toBe(false);
    expect(isFlamingoMarkerObject({ $ref: 123 })).toBe(false);
    expect(isFlamingoMarkerObject({ $asset: null })).toBe(false);
    expect(isFlamingoMarkerObject({ $ts: true })).toBe(false);
    expect(isFlamingoMarkerObject({ $siteRef: 123 })).toBe(false);
    expect(isFlamingoMarkerObject({ $secret: false })).toBe(false);
    expect(isFlamingoMarkerObject({ $secret: "yes" })).toBe(false);
  });
});

describe("extractRefCollection", () => {
  it("extracts parent collection paths for valid document reference paths", () => {
    expect(extractRefCollection("users/u1")).toBe("users");
    expect(extractRefCollection("teams/t1/tasks/k2")).toBe("teams/t1/tasks");
    expect(extractRefCollection("/teams/t1//tasks/k2/")).toBe("teams/t1/tasks");
  });

  it("returns null for empty, root-only, or odd-segment collection paths", () => {
    expect(extractRefCollection("")).toBeNull();
    expect(extractRefCollection("/")).toBeNull();
    expect(extractRefCollection("users")).toBeNull();
    expect(extractRefCollection("users/u1/posts")).toBeNull();
  });
});

describe("sanitizeRecordDataForDuplicate", () => {
  it("replaces top-level, nested, and array $secret and $identity markers with null and records paths", () => {
    const original = {
      title: "Webhook config",
      apiKey: { $secret: true, hint: "…f3a9", setAt: "2026-12-19T00:00:00.000Z" },
      inlineToken: { $secret: "sk_live_plaintext" },
      approvedBy: {
        $identity: "idn_abc",
        sealed: "v1.aa.bb",
        sig: "cc",
        keyId: "ses_1",
      },
      auth: {
        clientId: "cli_123",
        clientSecret: { $secret: true, hint: "…1234", setAt: "2026-12-19T00:00:00.000Z" },
      },
      items: [
        { name: "first", sig: { $identity: "idn_item_0", sealed: "s0" } },
        { name: "second", token: { $secret: "tok_2" } },
        { $secret: true, hint: "…9999" },
      ],
    };
    const snapshot = structuredClone(original);

    const result = sanitizeRecordDataForDuplicate(original);

    expect(result.data).toEqual({
      title: "Webhook config",
      apiKey: null,
      inlineToken: null,
      approvedBy: null,
      auth: {
        clientId: "cli_123",
        clientSecret: null,
      },
      items: [
        { name: "first", sig: null },
        { name: "second", token: null },
        null,
      ],
    });
    expect(result.clearedFields).toEqual([
      "apiKey",
      "inlineToken",
      "approvedBy",
      "auth.clientSecret",
      "items[0].sig",
      "items[1].token",
      "items[2]",
    ]);
    expect(original).toEqual(snapshot);
  });

  it("preserves $ref, $asset, $ts, $siteRef, regular fields, and non-marker shapes intact", () => {
    const original = {
      name: "Project",
      count: 7,
      active: true,
      note: null,
      owner: { $ref: "users/u1" },
      cover: { $asset: "ast_123" },
      createdAt: { $ts: "2026-12-19T00:00:00.000Z" },
      linkedDb: { $siteRef: "db_123", name: "Main" },
      notSecret: { $secret: false },
      notIdentity: { $identity: true },
      tags: ["alpha", "beta"],
      nested: { ok: 1 },
    };

    const result = sanitizeRecordDataForDuplicate(original);

    expect(result.clearedFields).toEqual([]);
    expect(result.data).toEqual(original);
    expect(result.data).not.toBe(original);
    expect(result.data.nested).not.toBe(original.nested);
    expect(result.data.tags).not.toBe(original.tags);
  });
});
