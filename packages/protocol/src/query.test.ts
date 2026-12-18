import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIVE_QUERY_LIMIT,
  DEFAULT_QUERY_LIMIT,
  LiveQueryClientFrameSchema,
  LiveQuerySchema,
  OidcProviderConfigSchema,
  QueryRequestSchema,
  parseLiveQueryLimit,
  validateLiveQueryLimit,
  validateQueryLimit,
} from "./index.ts";

const request = { collection: "tasks", op: "subscribe", subId: "s" };
const schemas = [QueryRequestSchema, LiveQuerySchema, LiveQueryClientFrameSchema];

describe("query and subscription inputs", () => {
  it("only defaults omitted limits and accepts both endpoints", () => {
    expect(validateLiveQueryLimit(undefined)).toBe(50);
    expect(parseLiveQueryLimit()).toBe(50);
    expect(validateQueryLimit(undefined)).toBe(DEFAULT_QUERY_LIMIT);
    expect(QueryRequestSchema.parse(request).limit).toBe(25);
    expect(LiveQuerySchema.parse(request).limit).toBe(DEFAULT_LIVE_QUERY_LIMIT);
    expect(LiveQueryClientFrameSchema.parse(request)).toMatchObject({ limit: 50 });
    for (const limit of [1, 100]) {
      expect(validateLiveQueryLimit(limit)).toBe(limit);
      expect(validateQueryLimit(limit)).toBe(limit);
      for (const schema of schemas) expect(schema.safeParse({ ...request, limit }).success).toBe(true);
    }
  });

  it.each([101, 1000])("accepts %i only for live queries", (limit) => {
    expect(validateLiveQueryLimit(limit)).toBe(limit);
    expect(parseLiveQueryLimit(String(limit))).toBe(limit);
    expect(LiveQuerySchema.parse({ ...request, limit }).limit).toBe(limit);
    expect(LiveQueryClientFrameSchema.parse({ ...request, limit })).toMatchObject({ limit });
    expect(() => validateQueryLimit(limit)).toThrow(expect.objectContaining({ code: "INVALID_QUERY" }));
    expect(QueryRequestSchema.safeParse({ ...request, limit }).success).toBe(false);
  });

  it.each([0, -1, 1.25, 1001, NaN, Infinity, "5", null, false, {}, [1]])("rejects limit %j", (limit) => {
    expect(() => validateLiveQueryLimit(limit)).toThrow(expect.objectContaining({ code: "INVALID_QUERY", details: { min: 1, max: 1000 } }));
    expect(() => validateQueryLimit(limit)).toThrow(expect.objectContaining({ code: "INVALID_QUERY", hint: expect.stringContaining("100") }));
    for (const schema of schemas) expect(schema.safeParse({ ...request, limit }).success).toBe(false);
  });

  it.each(["$in", "$nin", "$notIn", "$containsAny"])("bounds %s in nested clauses", (op) => {
    for (const size of [30, 31]) {
      const where = { $or: [{}, { $and: [{ tags: { [op]: Array(size).fill(0) } }] }] };
      for (const schema of schemas) expect(schema.safeParse({ ...request, where }).success).toBe(size === 30);
    }
  });

  it("checks branches, operand types and unknown operators while leaving literals alone", () => {
    for (const invalid of [
      { $and: [] }, { $or: Array(11).fill({}) }, { $or: [null] }, { $and: ["x"] }, { $what: [] },
      { x: { $in: 1 } }, { x: { $exists: 0 } }, { x: { $startsWith: true } }, { x: { $gt: {} } },
      { x: { $unknown: 1 } }, { x: { $eq: 1, extra: 2 } },
    ]) {
      const where = { $and: [{ $or: [{}, invalid] }] };
      for (const schema of schemas) expect(schema.safeParse({ ...request, where }).success).toBe(false);
    }
    const where = { profile: { name: "Ada", nested: { $ts: "literal" } }, stamp: { $eq: { $ts: "time" } } };
    expect(QueryRequestSchema.parse({ ...request, where }).where).toEqual(where);
  });
});

it("requires one or more nonblank audiences for each OIDC provider", () => {
  const provider = { id: "work", issuer: "https://id.example", jwksUri: "https://id.example/keys" };
  for (const audience of [undefined, "", "  ", null, [], ["app", " "], [1]]) {
    expect(OidcProviderConfigSchema.safeParse({ ...provider, audience }).success).toBe(false);
  }
  expect(OidcProviderConfigSchema.parse({ ...provider, audience: " app " }).audience).toBe("app");
  expect(OidcProviderConfigSchema.parse({ ...provider, audience: ["app"] }).audience).toEqual(["app"]);
  expect(OidcProviderConfigSchema.parse({ ...provider, audience: [" app ", "web"] }).audience).toEqual(["app", "web"]);
});
