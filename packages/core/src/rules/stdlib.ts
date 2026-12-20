import type { RulesSourcePos } from "@flamingo/protocol";
import {
  RulesDuration,
  RulesEvalError,
  RulesLimitError,
  RulesMap,
  RulesMapDiff,
  RulesPath,
  RulesSet,
  RulesTimestamp,
  checkInt,
  isUnknownValue,
  stringify,
  typeOf,
  type RulesValue,
  type WorkBudget,
} from "./values.ts";
import { compileRegex, RegexLimitError, RegexSyntaxError, type Regex } from "./regex.ts";

/** Global functions other than the document accessors (`get`, `exists`, `getAfter`, `existsAfter`). */
export const GLOBAL_FUNCTIONS = new Set(["debug", "int", "float", "string", "path"]);

/** Document accessor functions, handled by the evaluator because they read storage. */
export const DOCUMENT_FUNCTIONS = new Set(["get", "exists", "getAfter", "existsAfter"]);

/** Namespaced global functions (`math.abs(...)`, `timestamp.date(...)`, `duration.value(...)`). */
export const NAMESPACES = new Set(["math", "timestamp", "duration"]);

/** Fully qualified namespaced functions, used for static validation of calls. */
export const NAMESPACED_FUNCTIONS = new Set([
  "math.abs",
  "math.ceil",
  "math.floor",
  "math.round",
  "math.trunc",
  "math.sqrt",
  "math.pow",
  "math.isInfinite",
  "math.isNaN",
  "timestamp.value",
  "timestamp.date",
  "duration.value",
  "duration.time",
  "duration.abs",
]);

const NANOS_PER = {
  w: 7n * 24n * 3600n * 1_000_000_000n,
  d: 24n * 3600n * 1_000_000_000n,
  h: 3600n * 1_000_000_000n,
  m: 60n * 1_000_000_000n,
  s: 1_000_000_000n,
  ms: 1_000_000n,
  ns: 1n,
} as const;

/** Compile a user pattern, reporting bad syntax as a rules evaluation error. */
function regex(name: string, v: RulesValue, pos: RulesSourcePos | undefined): Regex {
  const pattern = expectString(name, v, pos);
  try {
    return compileRegex(pattern);
  } catch (err) {
    if (!(err instanceof RegexSyntaxError)) throw err;
    const shown = pattern.length > 80 ? `${pattern.slice(0, 80)}…` : pattern;
    throw new RulesEvalError(`Invalid regular expression '${shown}': ${err.message}`, pos);
  }
}

/** Run a regex operation, reporting an exhausted matching budget as a rules evaluation error. */
function runRegex<T>(run: () => T, pos: RulesSourcePos | undefined): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof RegexLimitError) throw new RulesLimitError(err.message, pos);
    throw err;
  }
}

function arity(name: string, args: RulesValue[], count: number, pos: RulesSourcePos | undefined): void {
  if (args.length !== count) {
    throw new RulesEvalError(`${name}() expects ${count} argument(s), got ${args.length}`, pos);
  }
}

function expectString(name: string, v: RulesValue, pos: RulesSourcePos | undefined): string {
  if (typeof v !== "string") throw new RulesEvalError(`${name}() expects a string, got ${typeOf(v)}`, pos);
  return v;
}

function expectInt(name: string, v: RulesValue, pos: RulesSourcePos | undefined): bigint {
  if (typeof v !== "bigint") throw new RulesEvalError(`${name}() expects an int, got ${typeOf(v)}`, pos);
  return v;
}

function expectNumber(name: string, v: RulesValue, pos: RulesSourcePos | undefined): number {
  if (typeof v === "bigint" || typeof v === "number") return Number(v);
  throw new RulesEvalError(`${name}() expects a number, got ${typeOf(v)}`, pos);
}

/** Accept either a list or a set as a collection argument. */
function expectItems(name: string, v: RulesValue, pos: RulesSourcePos | undefined): RulesValue[] {
  if (Array.isArray(v)) return v;
  if (v instanceof RulesSet) return v.items;
  throw new RulesEvalError(`${name}() expects a list or set, got ${typeOf(v)}`, pos);
}

function asSet(name: string, value: RulesValue, pos: RulesSourcePos | undefined, work: WorkBudget): RulesSet {
  return value instanceof RulesSet ? value : new RulesSet(expectItems(name, value, pos), work);
}

export function callGlobal(name: string, args: RulesValue[], pos: RulesSourcePos | undefined, work: WorkBudget): RulesValue {
  switch (name) {
    case "debug":
      arity(name, args, 1, pos);
      return args[0]!;
    case "int": {
      arity(name, args, 1, pos);
      const v = args[0]!;
      if (typeof v === "bigint") return v;
      if (typeof v === "number") {
        if (!Number.isFinite(v)) throw new RulesEvalError("int() of a non-finite float", pos);
        return checkInt(BigInt(Math.trunc(v)), pos);
      }
      if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return checkInt(BigInt(v.trim()), pos);
      throw new RulesEvalError(`int() cannot convert ${typeOf(v)}`, pos);
    }
    case "float": {
      arity(name, args, 1, pos);
      const v = args[0]!;
      if (typeof v === "number") return v;
      if (typeof v === "bigint") return Number(v);
      if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v);
      throw new RulesEvalError(`float() cannot convert ${typeOf(v)}`, pos);
    }
    case "string":
      arity(name, args, 1, pos);
      return stringify(args[0]!, work);
    case "path":
      arity(name, args, 1, pos);
      return RulesPath.parse(expectString(name, args[0]!, pos));

    case "math.abs": {
      arity(name, args, 1, pos);
      const v = args[0]!;
      if (typeof v === "bigint") return v < 0n ? checkInt(-v, pos) : v;
      return Math.abs(expectNumber(name, v, pos));
    }
    case "math.ceil":
      arity(name, args, 1, pos);
      return BigInt(Math.ceil(expectNumber(name, args[0]!, pos)));
    case "math.floor":
      arity(name, args, 1, pos);
      return BigInt(Math.floor(expectNumber(name, args[0]!, pos)));
    case "math.round":
      arity(name, args, 1, pos);
      return BigInt(Math.round(expectNumber(name, args[0]!, pos)));
    case "math.trunc":
      arity(name, args, 1, pos);
      return BigInt(Math.trunc(expectNumber(name, args[0]!, pos)));
    case "math.sqrt":
      arity(name, args, 1, pos);
      return Math.sqrt(expectNumber(name, args[0]!, pos));
    case "math.pow":
      arity(name, args, 2, pos);
      return Math.pow(expectNumber(name, args[0]!, pos), expectNumber(name, args[1]!, pos));
    case "math.isInfinite":
      arity(name, args, 1, pos);
      return !Number.isFinite(expectNumber(name, args[0]!, pos)) && !Number.isNaN(Number(args[0]));
    case "math.isNaN":
      arity(name, args, 1, pos);
      return Number.isNaN(expectNumber(name, args[0]!, pos));

    case "timestamp.value":
      arity(name, args, 1, pos);
      return RulesTimestamp.fromMillis(Number(expectInt(name, args[0]!, pos)));
    case "timestamp.date": {
      arity(name, args, 3, pos);
      const [y, m, d] = args.map((a) => Number(expectInt(name, a, pos))) as [number, number, number];
      return RulesTimestamp.fromMillis(Date.UTC(y, m - 1, d));
    }

    case "duration.value": {
      arity(name, args, 2, pos);
      const magnitude = expectInt(name, args[0]!, pos);
      const unit = expectString(name, args[1]!, pos) as keyof typeof NANOS_PER;
      const per = NANOS_PER[unit];
      if (per === undefined) {
        throw new RulesEvalError(`duration.value() unit must be one of w, d, h, m, s, ms, ns`, pos);
      }
      return new RulesDuration(magnitude * per);
    }
    case "duration.time": {
      arity(name, args, 4, pos);
      const [h, m, s, ns] = args.map((a) => expectInt(name, a, pos)) as [bigint, bigint, bigint, bigint];
      return new RulesDuration(h * NANOS_PER.h + m * NANOS_PER.m + s * NANOS_PER.s + ns);
    }
    case "duration.abs": {
      arity(name, args, 1, pos);
      const d = args[0];
      if (!(d instanceof RulesDuration)) throw new RulesEvalError("duration.abs() expects a duration", pos);
      return new RulesDuration(d.nanos < 0n ? -d.nanos : d.nanos);
    }
  }
  throw new RulesEvalError(`Unknown function '${name}'`, pos);
}

export function callMethod(receiver: RulesValue, name: string, args: RulesValue[], pos: RulesSourcePos | undefined, work: WorkBudget): RulesValue {
  if (typeof receiver === "string") return stringMethod(receiver, name, args, pos, work);
  if (Array.isArray(receiver)) return listMethod(receiver, name, args, pos, work);
  if (receiver instanceof RulesMap) return mapMethod(receiver, name, args, pos, work);
  if (receiver instanceof RulesSet) return setMethod(receiver, name, args, pos, work);
  if (receiver instanceof RulesMapDiff) return mapDiffMethod(receiver, name, args, pos);
  if (receiver instanceof RulesTimestamp) return timestampMethod(receiver, name, args, pos);
  if (receiver instanceof RulesDuration) return durationMethod(receiver, name, args, pos);
  if (receiver instanceof RulesPath && name === "size") {
    arity(name, args, 0, pos);
    return BigInt(receiver.segments.length);
  }
  throw new RulesEvalError(`Method '${name}' is not defined on ${typeOf(receiver)}`, pos);
}

function stringMethod(s: string, name: string, args: RulesValue[], pos: RulesSourcePos | undefined, work: WorkBudget): RulesValue {
  switch (name) {
    case "size":
      arity(name, args, 0, pos);
      work.charge(s.length);
      return BigInt([...s].length);
    case "lower":
      arity(name, args, 0, pos);
      work.charge(s.length);
      return s.toLowerCase();
    case "upper":
      arity(name, args, 0, pos);
      work.charge(s.length);
      return s.toUpperCase();
    case "trim":
      arity(name, args, 0, pos);
      work.charge(s.length);
      return s.trim();
    case "matches": {
      arity(name, args, 1, pos);
      const re = regex(name, args[0]!, pos);
      return runRegex(() => re.test(s, work), pos);
    }
    case "split": {
      arity(name, args, 1, pos);
      const re = regex(name, args[0]!, pos);
      return runRegex(() => re.split(s, work), pos);
    }
    case "replace": {
      arity(name, args, 2, pos);
      const re = regex(name, args[0]!, pos);
      const replacement = expectString(name, args[1]!, pos);
      return runRegex(() => re.replace(s, replacement, work), pos);
    }
  }
  throw new RulesEvalError(`Method '${name}' is not defined on string`, pos);
}

function listMethod(list: RulesValue[], name: string, args: RulesValue[], pos: RulesSourcePos | undefined, work: WorkBudget): RulesValue {
  const set = () => new RulesSet(list, work);
  switch (name) {
    case "size":
      arity(name, args, 0, pos);
      return BigInt(list.length);
    case "hasAll":
    case "hasAny":
    case "hasOnly":
      arity(name, args, 1, pos);
      return setMethod(set(), name, args, pos, work);
    case "toSet":
      arity(name, args, 0, pos);
      return set();
    case "concat": {
      arity(name, args, 1, pos);
      const other = expectItems(name, args[0]!, pos);
      work.charge(list.length + other.length);
      return list.concat(other);
    }
    case "removeAll": {
      arity(name, args, 1, pos);
      const remove = asSet(name, args[0]!, pos, work);
      return list.filter((item) => !remove.has(item, work));
    }
    case "join": {
      arity(name, args, 1, pos);
      const sep = expectString(name, args[0]!, pos);
      work.charge(list.length + Math.max(0, list.length - 1) * sep.length);
      return list
        .map((item) => {
          if (typeof item !== "string") throw new RulesEvalError("join() requires a list of strings", pos);
          work.charge(item.length);
          return item;
        })
        .join(sep);
    }
  }
  throw new RulesEvalError(`Method '${name}' is not defined on list`, pos);
}

function mapMethod(map: RulesMap, name: string, args: RulesValue[], pos: RulesSourcePos | undefined, work: WorkBudget): RulesValue {
  switch (name) {
    case "size":
      arity(name, args, 0, pos);
      if (map.partial) throw new RulesEvalError("Cannot call 'size()' on an unconstrained query map", pos);
      return BigInt(map.size);
    case "keys":
      arity(name, args, 0, pos);
      if (map.partial) throw new RulesEvalError("Cannot call 'keys()' on an unconstrained query map", pos);
      work.charge(map.size);
      return map.keys();
    case "values":
      arity(name, args, 0, pos);
      if (map.partial) throw new RulesEvalError("Cannot call 'values()' on an unconstrained query map", pos);
      work.charge(map.size);
      return map.values();
    case "diff": {
      arity(name, args, 1, pos);
      const other = args[0];
      if (!(other instanceof RulesMap)) throw new RulesEvalError("diff() expects a map", pos);
      if (map.partial || other.partial) {
        throw new RulesEvalError("Cannot call 'diff()' on an unconstrained query map", pos);
      }
      return new RulesMapDiff(map, other, work);
    }
    case "get": {
      arity(name, args, 2, pos);
      const key = args[0]!;
      const fallback = args[1]!;
      const keys = typeof key === "string" ? [key] : Array.isArray(key) ? key : null;
      if (keys) work.charge(keys.length);
      if (!keys || keys.some((k) => typeof k !== "string")) {
        throw new RulesEvalError("get() key must be a string or a list of strings", pos);
      }
      let cur: RulesValue = map;
      for (const k of keys as string[]) {
        if (!(cur instanceof RulesMap)) return fallback;
        if (!cur.has(k)) {
          if (cur.partial) {
            throw new RulesEvalError(`Key '${k}' is not constrained by the query`, pos);
          }
          return fallback;
        }
        const next: RulesValue = cur.get(k)!;
        if (isUnknownValue(next)) {
          throw new RulesEvalError(`Key '${k}' is not constrained by the query`, pos);
        }
        cur = next;
      }
      return cur;
    }
  }
  throw new RulesEvalError(`Method '${name}' is not defined on map`, pos);
}

function setMethod(set: RulesSet, name: string, args: RulesValue[], pos: RulesSourcePos | undefined, work: WorkBudget): RulesValue {
  switch (name) {
    case "size":
      arity(name, args, 0, pos);
      return BigInt(set.items.length);
    case "hasAll":
      arity(name, args, 1, pos);
      return expectItems(name, args[0]!, pos).every((item) => set.has(item, work));
    case "hasAny":
      arity(name, args, 1, pos);
      return expectItems(name, args[0]!, pos).some((item) => set.has(item, work));
    case "hasOnly": {
      arity(name, args, 1, pos);
      const allowed = asSet(name, args[0]!, pos, work);
      return set.items.every((item) => allowed.has(item, work));
    }
    case "union": {
      arity(name, args, 1, pos);
      const other = expectItems(name, args[0]!, pos);
      work.charge(set.items.length + other.length);
      return new RulesSet(set.items.concat(other), work);
    }
    case "intersection": {
      arity(name, args, 1, pos);
      const other = asSet(name, args[0]!, pos, work);
      return new RulesSet(set.items.filter((item) => other.has(item, work)), work);
    }
    case "difference": {
      arity(name, args, 1, pos);
      const other = asSet(name, args[0]!, pos, work);
      return new RulesSet(set.items.filter((item) => !other.has(item, work)), work);
    }
  }
  throw new RulesEvalError(`Method '${name}' is not defined on set`, pos);
}

function mapDiffMethod(diff: RulesMapDiff, name: string, args: RulesValue[], pos: RulesSourcePos | undefined): RulesValue {
  arity(name, args, 0, pos);
  switch (name) {
    case "addedKeys":
      return diff.addedKeys();
    case "removedKeys":
      return diff.removedKeys();
    case "changedKeys":
      return diff.changedKeys();
    case "affectedKeys":
      return diff.affectedKeys();
    case "unchangedKeys":
      return diff.unchangedKeys();
  }
  throw new RulesEvalError(`Method '${name}' is not defined on map_diff`, pos);
}

function timestampMethod(ts: RulesTimestamp, name: string, args: RulesValue[], pos: RulesSourcePos | undefined): RulesValue {
  arity(name, args, 0, pos);
  const d = ts.toDate();
  switch (name) {
    case "toMillis":
      return BigInt(ts.millis);
    case "year":
      return BigInt(d.getUTCFullYear());
    case "month":
      return BigInt(d.getUTCMonth() + 1);
    case "day":
      return BigInt(d.getUTCDate());
    case "hours":
      return BigInt(d.getUTCHours());
    case "minutes":
      return BigInt(d.getUTCMinutes());
    case "seconds":
      return BigInt(d.getUTCSeconds());
    case "nanos":
      return ts.epochNanos % 1_000_000_000n;
    case "dayOfWeek":
      // 1 = Monday ... 7 = Sunday
      return BigInt(d.getUTCDay() === 0 ? 7 : d.getUTCDay());
    case "dayOfYear": {
      const start = Date.UTC(d.getUTCFullYear(), 0, 1);
      return BigInt(Math.floor((ts.millis - start) / 86_400_000) + 1);
    }
    case "date":
      return RulesTimestamp.fromMillis(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    case "time": {
      const midnight = BigInt(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())) * 1_000_000n;
      return new RulesDuration(ts.epochNanos - midnight);
    }
  }
  throw new RulesEvalError(`Method '${name}' is not defined on timestamp`, pos);
}

function durationMethod(d: RulesDuration, name: string, args: RulesValue[], pos: RulesSourcePos | undefined): RulesValue {
  arity(name, args, 0, pos);
  switch (name) {
    case "seconds":
      return d.nanos / 1_000_000_000n;
    case "nanos":
      return d.nanos % 1_000_000_000n;
  }
  throw new RulesEvalError(`Method '${name}' is not defined on duration`, pos);
}
