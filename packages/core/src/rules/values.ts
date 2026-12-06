import type { RulesSourcePos } from "@flamingo/protocol";

/**
 * Runtime value model of the rules language.
 * - `int` is a `bigint` (64-bit, truncating division), `float` is a JS `number`.
 * - Maps, sets, paths, timestamps, durations, and map diffs are dedicated classes so
 *   method dispatch and `is` checks are exact.
 */
export type RulesValue =
  | null
  | boolean
  | bigint
  | number
  | string
  | RulesValue[]
  | RulesMap
  | RulesSet
  | RulesPath
  | RulesTimestamp
  | RulesDuration
  | RulesMapDiff;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Evaluation error. Inside an `allow` condition it means "deny". */
export class RulesEvalError extends Error {
  readonly pos: RulesSourcePos | null;
  constructor(message: string, pos?: RulesSourcePos | null) {
    super(pos ? `${message} (line ${pos.line}, column ${pos.column})` : message);
    this.name = "RulesEvalError";
    this.pos = pos ?? null;
  }
}

/** An evaluation stopped by a work limit: it says nothing about the request, so it must never admit one. */
export class RulesLimitError extends RulesEvalError {
  constructor(message: string, pos?: RulesSourcePos | null) {
    super(message, pos);
    this.name = "RulesLimitError";
  }
}

export class RulesMap {
  readonly entries: ReadonlyMap<string, RulesValue>;
  constructor(entries: Iterable<[string, RulesValue]> = []) {
    this.entries = new Map(entries);
  }
  static of(obj: Record<string, RulesValue>): RulesMap {
    return new RulesMap(Object.entries(obj));
  }
  has(key: string): boolean {
    return this.entries.has(key);
  }
  get(key: string): RulesValue | undefined {
    return this.entries.get(key);
  }
  keys(): string[] {
    return [...this.entries.keys()];
  }
  values(): RulesValue[] {
    return [...this.entries.values()];
  }
  get size(): number {
    return this.entries.size;
  }
}

export class RulesSet {
  readonly items: RulesValue[];
  constructor(items: Iterable<RulesValue>) {
    const unique: RulesValue[] = [];
    for (const item of items) {
      if (!unique.some((u) => rulesEquals(u, item))) unique.push(item);
    }
    this.items = unique;
  }
  has(value: RulesValue): boolean {
    return this.items.some((item) => rulesEquals(item, value));
  }
}

export class RulesPath {
  readonly segments: readonly string[];
  constructor(segments: readonly string[]) {
    this.segments = segments;
  }
  static parse(text: string): RulesPath {
    return new RulesPath(text.split("/").filter(Boolean));
  }
  toString(): string {
    return `/${this.segments.join("/")}`;
  }
}

/** Nanosecond-precision instant. */
export class RulesTimestamp {
  readonly epochNanos: bigint;
  constructor(epochNanos: bigint) {
    this.epochNanos = epochNanos;
  }
  static fromMillis(ms: number): RulesTimestamp {
    return new RulesTimestamp(BigInt(Math.trunc(ms)) * 1_000_000n);
  }
  static fromIso(iso: string): RulesTimestamp | null {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) return null;
    // Preserve sub-millisecond digits when present (e.g. 2026-01-01T00:00:00.123456789Z).
    const frac = /\.(\d+)/.exec(iso)?.[1] ?? "";
    const extraNanos = frac.length > 3 ? BigInt(frac.slice(3, 9).padEnd(6, "0")) : 0n;
    return new RulesTimestamp(BigInt(ms) * 1_000_000n + extraNanos);
  }
  get millis(): number {
    return Number(this.epochNanos / 1_000_000n);
  }
  toDate(): Date {
    return new Date(this.millis);
  }
}

export class RulesDuration {
  readonly nanos: bigint;
  constructor(nanos: bigint) {
    this.nanos = nanos;
  }
}

export class RulesMapDiff {
  readonly left: RulesMap;
  readonly right: RulesMap;
  constructor(left: RulesMap, right: RulesMap) {
    this.left = left;
    this.right = right;
  }
  addedKeys(): RulesSet {
    return new RulesSet(this.left.keys().filter((k) => !this.right.has(k)));
  }
  removedKeys(): RulesSet {
    return new RulesSet(this.right.keys().filter((k) => !this.left.has(k)));
  }
  changedKeys(): RulesSet {
    return new RulesSet(
      this.left.keys().filter((k) => this.right.has(k) && !rulesEquals(this.left.get(k)!, this.right.get(k)!)),
    );
  }
  unchangedKeys(): RulesSet {
    return new RulesSet(
      this.left.keys().filter((k) => this.right.has(k) && rulesEquals(this.left.get(k)!, this.right.get(k)!)),
    );
  }
  affectedKeys(): RulesSet {
    return new RulesSet([
      ...this.addedKeys().items,
      ...this.removedKeys().items,
      ...this.changedKeys().items,
    ]);
  }
}

export function checkInt(value: bigint, pos: RulesSourcePos | undefined): bigint {
  if (value < INT64_MIN || value > INT64_MAX) throw new RulesEvalError("Integer overflow", pos);
  return value;
}

export function typeOf(value: RulesValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "bigint") return "int";
  if (typeof value === "number") return "float";
  if (typeof value === "string") return "string";
  if (Array.isArray(value)) return "list";
  if (value instanceof RulesMap) return "map";
  if (value instanceof RulesSet) return "set";
  if (value instanceof RulesPath) return "path";
  if (value instanceof RulesTimestamp) return "timestamp";
  if (value instanceof RulesDuration) return "duration";
  return "map_diff";
}

/** `value is <typeName>` */
export function isOfType(value: RulesValue, typeName: string): boolean {
  const actual = typeOf(value);
  if (typeName === "number") return actual === "int" || actual === "float";
  return actual === typeName;
}

function isNumeric(v: RulesValue): v is bigint | number {
  return typeof v === "bigint" || typeof v === "number";
}

export function rulesEquals(a: RulesValue, b: RulesValue): boolean {
  if (isNumeric(a) && isNumeric(b)) {
    return typeof a === typeof b ? a === b : Number(a) === Number(b);
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return a === b;
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => rulesEquals(item, b[i]!));
  }
  if (a instanceof RulesMap) {
    return (
      b instanceof RulesMap &&
      a.size === b.size &&
      a.keys().every((k) => b.has(k) && rulesEquals(a.get(k)!, b.get(k)!))
    );
  }
  if (a instanceof RulesSet) {
    return b instanceof RulesSet && a.items.length === b.items.length && a.items.every((i) => b.has(i));
  }
  if (a instanceof RulesPath) {
    return (
      b instanceof RulesPath &&
      a.segments.length === b.segments.length &&
      a.segments.every((s, i) => s === b.segments[i])
    );
  }
  if (a instanceof RulesTimestamp) return b instanceof RulesTimestamp && a.epochNanos === b.epochNanos;
  if (a instanceof RulesDuration) return b instanceof RulesDuration && a.nanos === b.nanos;
  return false;
}

/** Three-way comparison for `<`, `<=`, `>`, `>=`. Throws for incomparable operands. */
export function rulesCompare(a: RulesValue, b: RulesValue, pos: RulesSourcePos | undefined): number {
  if (isNumeric(a) && isNumeric(b)) {
    if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : a > b ? 1 : 0;
    const x = Number(a);
    const y = Number(b);
    // NaN is unordered: comparing it is an error, never "equal" (which would pass <= and >=).
    if (Number.isNaN(x) || Number.isNaN(y)) throw new RulesEvalError("Cannot compare NaN", pos);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (a instanceof RulesTimestamp && b instanceof RulesTimestamp) {
    return a.epochNanos < b.epochNanos ? -1 : a.epochNanos > b.epochNanos ? 1 : 0;
  }
  if (a instanceof RulesDuration && b instanceof RulesDuration) {
    return a.nanos < b.nanos ? -1 : a.nanos > b.nanos ? 1 : 0;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      const c = rulesCompare(a[i]!, b[i]!, pos);
      if (c !== 0) return c;
    }
    return a.length - b.length;
  }
  throw new RulesEvalError(`Cannot compare ${typeOf(a)} with ${typeOf(b)}`, pos);
}

/**
 * Convert stored Flamingo document JSON into rules values.
 * Integral numbers become `int`, fractional numbers `float`, and `{ $ts }` markers `timestamp`.
 */
export function fromJson(value: unknown): RulesValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isSafeInteger(value) ? BigInt(value) : value;
  if (Array.isArray(value)) return value.map(fromJson);
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.length === 1 && typeof obj.$ts === "string") {
      const ts = RulesTimestamp.fromIso(obj.$ts);
      if (ts) return ts;
    }
    return new RulesMap(keys.map((k) => [k, fromJson(obj[k])]));
  }
  return null;
}

/** Convert a rules value back into plain JSON (used for traces and debug output). */
export function toJson(value: RulesValue): unknown {
  if (typeof value === "bigint") return Number(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(toJson);
  if (value instanceof RulesMap) {
    return Object.fromEntries(value.keys().map((k) => [k, toJson(value.get(k)!)]));
  }
  if (value instanceof RulesSet) return value.items.map(toJson);
  if (value instanceof RulesPath) return value.toString();
  if (value instanceof RulesTimestamp) return { $ts: value.toDate().toISOString() };
  if (value instanceof RulesDuration) return { seconds: Number(value.nanos / 1_000_000_000n), nanos: Number(value.nanos % 1_000_000_000n) };
  return {
    addedKeys: toJson(value.addedKeys()),
    removedKeys: toJson(value.removedKeys()),
    changedKeys: toJson(value.changedKeys()),
  };
}

/** `string(value)` conversion. */
export function stringify(value: RulesValue): string {
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "number") return Number.isInteger(value) ? value.toFixed(1) : String(value);
  if (value instanceof RulesPath) return value.toString();
  if (value instanceof RulesTimestamp) return value.toDate().toISOString();
  return JSON.stringify(toJson(value));
}
