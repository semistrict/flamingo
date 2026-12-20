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

/**
 * Sentinel path segment for static query proving when a document ID or wildcard segment is not
 * constrained by the query. (`\0` never appears in real document IDs.)
 */
export const UNKNOWN_SEGMENT = "\u0000unknown";

/** Sentinel value for fields and path wildcards not statically constrained by a query. */
export const UNKNOWN_VALUE: unique symbol = Symbol("unknown");

/** `UNKNOWN_VALUE` typed as `RulesValue` for storing inside partial probe maps and scopes. */
export const UNKNOWN_RULES_VALUE: RulesValue = UNKNOWN_VALUE as unknown as RulesValue;

/** Whether `value` is the static-proving unknown sentinel. */
export function isUnknownValue(value: unknown): boolean {
  return value === UNKNOWN_VALUE;
}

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
  /**
   * When true, unmentioned keys represent unknown values (static query probe) rather than absent
   * keys. Operations that rely on absence or the complete key set throw `RulesEvalError`.
   */
  readonly partial: boolean;
  constructor(entries: Iterable<[string, RulesValue]> = [], opts?: { partial?: boolean }) {
    this.entries = new Map(entries);
    this.partial = opts?.partial === true;
  }
  static of(obj: Record<string, RulesValue>, opts?: { partial?: boolean }): RulesMap {
    return new RulesMap(Object.entries(obj), opts);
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

/** Shared by nested value operations, including composite equality checks. */
export interface WorkBudget {
  charge(units: number): void;
}

type Primitive = null | boolean | string | bigint | number;

export class RulesSet {
  readonly items: RulesValue[] = [];
  // Map keys carry their own type tags. Keep exact integers, plus their rounded
  // numeric keys for float lookups. Two distinct int64s may round to the same
  // float but must never match each other.
  private readonly primitives = new Map<Primitive, "exact" | "rounded">();
  private readonly composites: RulesValue[] = [];

  constructor(items: Iterable<RulesValue>, work?: WorkBudget) {
    for (const item of items) {
      if (this.has(item, work)) continue;
      this.items.push(item);
      if (item !== null && typeof item === "object") {
        this.composites.push(item);
      } else if (!Number.isNaN(item)) {
        if (typeof item === "bigint") {
          const numeric = Number(item);
          if (!Number.isSafeInteger(numeric)) this.primitives.set(item, "exact");
          this.primitives.set(numeric, Number.isSafeInteger(numeric) ? "exact" : "rounded");
        } else {
          this.primitives.set(item, "exact");
        }
      }
    }
  }

  has(value: RulesValue, work?: WorkBudget): boolean {
    work?.charge(1);
    if (value !== null && typeof value === "object") {
      return this.composites.some((item) => rulesEquals(item, value, work));
    }
    return this.primitives.has(value) ||
      (typeof value === "bigint" && this.primitives.get(Number(value)) === "exact");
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
  private readonly work?: WorkBudget;
  constructor(left: RulesMap, right: RulesMap, work?: WorkBudget) {
    this.work = work;
    this.left = left;
    this.right = right;
  }

  private select(map: RulesMap, include: (key: string, value: RulesValue) => boolean): RulesSet {
    this.work?.charge(map.size);
    const keys: string[] = [];
    for (const [key, value] of map.entries) {
      if (include(key, value)) keys.push(key);
    }
    return new RulesSet(keys, this.work);
  }

  addedKeys(): RulesSet {
    return this.select(this.left, (key) => !this.right.has(key));
  }
  removedKeys(): RulesSet {
    return this.select(this.right, (key) => !this.left.has(key));
  }
  changedKeys(): RulesSet {
    return this.commonKeys(false);
  }
  unchangedKeys(): RulesSet {
    return this.commonKeys(true);
  }
  private commonKeys(equal: boolean): RulesSet {
    return this.select(this.left, (key, value) =>
      this.right.has(key) && rulesEquals(value, this.right.get(key)!, this.work) === equal,
    );
  }
  affectedKeys(): RulesSet {
    // Preserve added, removed, changed order without constructing three intermediate sets.
    this.work?.charge(this.left.size + this.right.size);
    const keys: string[] = [];
    const changed: string[] = [];
    for (const [key, value] of this.left.entries) {
      if (!this.right.has(key)) keys.push(key);
      else if (!rulesEquals(value, this.right.get(key)!, this.work)) changed.push(key);
    }
    for (const key of this.right.entries.keys()) {
      if (!this.left.has(key)) keys.push(key);
    }
    return new RulesSet(keys.concat(changed), this.work);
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

export function rulesEquals(a: RulesValue, b: RulesValue, work?: WorkBudget): boolean {
  work?.charge(1);
  if (isUnknownValue(a) || isUnknownValue(b)) {
    throw new RulesEvalError("Cannot compare a value not constrained by the query");
  }
  if (isNumeric(a) && isNumeric(b)) {
    return typeof a === typeof b ? a === b : Number(a) === Number(b);
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return a === b;
  }
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => rulesEquals(item, b[i]!, work));
  }
  if (a instanceof RulesMap) {
    if (!(b instanceof RulesMap)) return false;
    if (a.partial || b.partial) {
      throw new RulesEvalError("Cannot compare an unconstrained query map for equality");
    }
    if (a.size !== b.size) return false;
    for (const [key, value] of a.entries) {
      if (!b.has(key) || !rulesEquals(value, b.get(key)!, work)) return false;
    }
    return true;
  }
  if (a instanceof RulesSet) {
    return b instanceof RulesSet && a.items.length === b.items.length && a.items.every((i) => b.has(i, work));
  }
  if (a instanceof RulesPath) {
    if (!(b instanceof RulesPath)) return false;
    work?.charge(a.segments.length);
    if (a.segments.length !== b.segments.length) return false;
    let sawUnknown = false;
    for (let i = 0; i < a.segments.length; i++) {
      if (a.segments[i] === UNKNOWN_SEGMENT || b.segments[i] === UNKNOWN_SEGMENT) {
        sawUnknown = true;
      } else if (a.segments[i] !== b.segments[i]) {
        return false;
      }
    }
    if (sawUnknown) throw new RulesEvalError("Cannot compare a path with unconstrained segments");
    return true;
  }
  if (a instanceof RulesTimestamp) return b instanceof RulesTimestamp && a.epochNanos === b.epochNanos;
  if (a instanceof RulesDuration) return b instanceof RulesDuration && a.nanos === b.nanos;
  return false;
}

/** Three-way comparison for `<`, `<=`, `>`, `>=`. Throws for incomparable operands. */
export function rulesCompare(a: RulesValue, b: RulesValue, pos: RulesSourcePos | undefined, work?: WorkBudget): number {
  work?.charge(1);
  if (isUnknownValue(a) || isUnknownValue(b)) {
    throw new RulesEvalError("Cannot compare a value not constrained by the query", pos);
  }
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
      const c = rulesCompare(a[i]!, b[i]!, pos, work);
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
export function toJson(value: RulesValue, work?: WorkBudget): unknown {
  if (isUnknownValue(value)) throw new RulesEvalError("Cannot convert an unconstrained query value to JSON");
  work?.charge(typeof value === "string" ? value.length + 1 : 1);
  if (typeof value === "bigint") return Number(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => toJson(v, work));
  if (value instanceof RulesMap) {
    if (value.partial) throw new RulesEvalError("Cannot convert an unconstrained query map to JSON");
    work?.charge(value.size);
    return Object.fromEntries(value.keys().map((k) => [k, toJson(value.get(k)!, work)]));
  }
  if (value instanceof RulesSet) return value.items.map((v) => toJson(v, work));
  if (value instanceof RulesPath) return value.toString();
  if (value instanceof RulesTimestamp) return { $ts: value.toDate().toISOString() };
  if (value instanceof RulesDuration) return { seconds: Number(value.nanos / 1_000_000_000n), nanos: Number(value.nanos % 1_000_000_000n) };
  return {
    addedKeys: toJson(value.addedKeys(), work),
    removedKeys: toJson(value.removedKeys(), work),
    changedKeys: toJson(value.changedKeys(), work),
  };
}

/** `string(value)` conversion. */
export function stringify(value: RulesValue, work?: WorkBudget): string {
  if (isUnknownValue(value)) throw new RulesEvalError("Cannot convert an unconstrained query value to string");
  if (typeof value === "string") return value;
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "number") return Number.isInteger(value) ? value.toFixed(1) : String(value);
  if (value instanceof RulesPath) {
    if (value.segments.includes(UNKNOWN_SEGMENT)) {
      throw new RulesEvalError("Cannot convert a path with unconstrained segments to string");
    }
    return value.toString();
  }
  if (value instanceof RulesTimestamp) return value.toDate().toISOString();
  return JSON.stringify(toJson(value, work));
}
