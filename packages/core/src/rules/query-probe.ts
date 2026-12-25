import { isFilterOperators, isSystemQueryField, referenceTarget, type QueryWhere } from "@flamingo/protocol";
import {
  fromJson,
  rulesEquals,
  RulesMap,
  RulesPath,
  RulesTimestamp,
  UNKNOWN_RULES_VALUE,
  UNKNOWN_SEGMENT,
  type RulesValue,
} from "./values.ts";

/** Maximum probe combinations expanded across `$in` / `$or` before falling back to unconstrained. */
export const MAX_QUERY_PROBES = 64;
const MAX_WHERE_DEPTH = 64;

/** A statically derived probe for one combination of `where` equality constraints. */
export interface QueryProbe {
  /** Probe `resource` map (`data`, `id`, `__name__`, `flamingo`) with `partial: true` semantics. */
  resource: RulesMap;
  /** Valid single-segment document ID if pinned by `where.id`, otherwise `null`. */
  docId: string | null;
}

type FieldValues = {
  /** Exact equality values (already converted to `RulesValue` for data fields, or raw JSON for system fields). */
  raw: unknown[];
  rules: RulesValue[];
};

type BranchConstraints = Map<string, FieldValues>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTimestampMarker(value: unknown): value is { $ts: string } {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && typeof value.$ts === "string";
}

function isExactEqualityValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (isTimestampMarker(value)) return RulesTimestamp.fromIso(value.$ts) !== null;
  return false;
}

function dedupeValues(rawItems: unknown[]): FieldValues | null {
  if (rawItems.length === 0 || rawItems.length > MAX_QUERY_PROBES) return null;
  const raw: unknown[] = [];
  const rules: RulesValue[] = [];
  for (const item of rawItems) {
    if (!isExactEqualityValue(item)) return null;
    const rv = fromJson(item);
    if (!rules.some((existing) => rulesEquals(existing, rv))) {
      raw.push(item);
      rules.push(rv);
    }
  }
  return raw.length > 0 ? { raw, rules } : null;
}

function intersectFieldValues(a: FieldValues, b: FieldValues): FieldValues | null {
  const raw: unknown[] = [];
  const rules: RulesValue[] = [];
  for (let i = 0; i < a.rules.length; i++) {
    const rv = a.rules[i]!;
    if (b.rules.some((other) => rulesEquals(rv, other))) {
      raw.push(a.raw[i]!);
      rules.push(rv);
    }
  }
  return raw.length > 0 ? { raw, rules } : null;
}

/**
 * The one reference (`$user`, `$ref`, `$siteRef`) every document matching `condition` holds, as what
 * is known of that marker: its target, and not what else it carries.
 */
function extractReference(condition: unknown): { part: string; values: FieldValues } | null {
  const reference = referenceTarget(isFilterOperators(condition) ? condition.$eq : condition);
  return reference && { part: reference.kind, values: dedupeValues([reference.target])! };
}

/**
 * Extract ONLY exact equality constraints guaranteed to hold on every document matching `condition`.
 * Range, prefix, inequality, existence, and array membership operators return `null` (unconstrained).
 */
function extractExactCondition(condition: unknown): FieldValues | null {
  if (!isFilterOperators(condition)) {
    return isExactEqualityValue(condition) ? dedupeValues([condition]) : null;
  }
  let result: FieldValues | null = null;
  if ("$eq" in condition) {
    const eqVals = dedupeValues([condition.$eq]);
    if (eqVals) result = eqVals;
  }
  if ("$in" in condition) {
    const rawIn = condition.$in;
    // Empty or oversized `$in` stays unconstrained so it can never bypass rules.
    if (Array.isArray(rawIn) && rawIn.length > 0 && rawIn.length <= MAX_QUERY_PROBES) {
      const inVals = dedupeValues(rawIn);
      if (inVals) {
        if (result) {
          const both = intersectFieldValues(result, inVals);
          // Contradictory `$eq` + `$in` falls back to unconstrained rather than vacuously allowing.
          result = both;
        } else {
          result = inVals;
        }
      }
    }
  }
  return result;
}

function constrainBranch(branch: BranchConstraints, field: string, values: FieldValues): BranchConstraints {
  const next = new Map(branch);
  const existing = next.get(field);
  if (!existing) {
    next.set(field, values);
    return next;
  }
  const merged = intersectFieldValues(existing, values);
  if (merged) next.set(field, merged);
  else next.delete(field);
  return next;
}

function mergeBranches(a: BranchConstraints, b: BranchConstraints): BranchConstraints {
  let merged: BranchConstraints = new Map(a);
  for (const [field, values] of b) {
    merged = constrainBranch(merged, field, values);
  }
  return merged;
}

function cartesianMerge(left: BranchConstraints[], right: BranchConstraints[]): BranchConstraints[] {
  if (left.length * right.length > MAX_QUERY_PROBES) {
    // Keeping `left` alone is always sound: `A && B` implies `A`.
    return left;
  }
  const out: BranchConstraints[] = [];
  for (const l of left) {
    for (const r of right) out.push(mergeBranches(l, r));
  }
  return out;
}

function extractBranches(where: QueryWhere | undefined, depth = 0): BranchConstraints[] {
  if (!where || !isPlainObject(where) || depth > MAX_WHERE_DEPTH) return [new Map()];
  let branches: BranchConstraints[] = [new Map()];

  for (const [key, condition] of Object.entries(where)) {
    if (key === "$and" || key === "$or" || key.startsWith("$")) continue;
    if (key.split(".").some((seg) => seg.length === 0 || seg.startsWith("$"))) continue;
    const exact = extractExactCondition(condition);
    if (exact) {
      branches = branches.map((b) => constrainBranch(b, key, exact));
      continue;
    }
    const reference = extractReference(condition);
    if (reference) {
      branches = branches.map((b) => constrainBranch(b, `${key}.${reference.part}`, reference.values));
    }
  }

  if (Array.isArray(where.$and)) {
    for (const clause of where.$and) {
      if (!isPlainObject(clause)) continue;
      const sub = extractBranches(clause as QueryWhere, depth + 1);
      branches = cartesianMerge(branches, sub);
    }
  }

  if (Array.isArray(where.$or) && where.$or.length > 0) {
    const orBranches: BranchConstraints[] = [];
    for (const clause of where.$or) {
      if (!isPlainObject(clause)) {
        orBranches.push(new Map());
        continue;
      }
      orBranches.push(...extractBranches(clause as QueryWhere, depth + 1));
      if (orBranches.length > MAX_QUERY_PROBES) break;
    }
    if (orBranches.length > 0 && orBranches.length <= MAX_QUERY_PROBES) {
      branches = cartesianMerge(branches, orBranches);
    }
  }

  return branches;
}

type Assignment = Map<string, { raw: unknown; rules: RulesValue }>;

function expandBranchAssignments(branch: BranchConstraints): Assignment[] {
  let assignments: Assignment[] = [new Map()];
  for (const [field, values] of branch) {
    if (assignments.length * values.rules.length > MAX_QUERY_PROBES) {
      // Exceeding probe cap: treat this field as unconstrained (sound).
      continue;
    }
    const next: Assignment[] = [];
    for (const base of assignments) {
      for (let i = 0; i < values.rules.length; i++) {
        const copy = new Map(base);
        copy.set(field, { raw: values.raw[i]!, rules: values.rules[i]! });
        next.push(copy);
      }
    }
    assignments = next;
  }
  return assignments;
}

interface DataTree {
  children: Map<string, DataTree | RulesValue>;
}

function buildPartialDataMap(entries: Array<[string, RulesValue]>): RulesMap {
  const root: DataTree = { children: new Map() };
  const conflictedRoots = new Set<string>();

  for (const [fieldPath, value] of entries) {
    const parts = fieldPath.split(".");
    const topKey = parts[0]!;
    if (conflictedRoots.has(topKey)) continue;

    let current = root;
    let conflict = false;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i]!;
      const existing = current.children.get(seg);
      if (existing === undefined) {
        const child: DataTree = { children: new Map() };
        current.children.set(seg, child);
        current = child;
      } else if (isDataTree(existing)) {
        current = existing;
      } else {
        conflict = true;
        break;
      }
    }
    if (conflict) {
      conflictedRoots.add(topKey);
      root.children.delete(topKey);
      continue;
    }
    const leaf = parts.at(-1)!;
    const existingLeaf = current.children.get(leaf);
    if (existingLeaf !== undefined && isDataTree(existingLeaf)) {
      conflictedRoots.add(topKey);
      root.children.delete(topKey);
      continue;
    }
    current.children.set(leaf, value);
  }

  return treeToPartialRulesMap(root);
}

function isDataTree(value: DataTree | RulesValue): value is DataTree {
  return value !== null && typeof value === "object" && "children" in value && value.children instanceof Map;
}

function treeToPartialRulesMap(tree: DataTree): RulesMap {
  const entries: Array<[string, RulesValue]> = [];
  for (const [key, val] of tree.children) {
    entries.push([key, isDataTree(val) ? treeToPartialRulesMap(val) : val]);
  }
  return new RulesMap(entries, { partial: true });
}

function validDocIdSegment(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.includes("/") || value === UNKNOWN_SEGMENT) {
    return null;
  }
  return value;
}

function assignmentToProbe(assignment: Assignment, collectionPath: string | null): QueryProbe {
  const dataEntries: Array<[string, RulesValue]> = [];
  let docId: string | null = null;
  let resourceId: RulesValue = UNKNOWN_RULES_VALUE;
  let resourceName: RulesValue = UNKNOWN_RULES_VALUE;
  let ownerId: RulesValue = UNKNOWN_RULES_VALUE;
  let sessionId: RulesValue = UNKNOWN_RULES_VALUE;
  let version: RulesValue = UNKNOWN_RULES_VALUE;
  let createTime: RulesValue = UNKNOWN_RULES_VALUE;
  let updateTime: RulesValue = UNKNOWN_RULES_VALUE;

  for (const [field, { raw, rules }] of assignment) {
    if (!isSystemQueryField(field)) {
      dataEntries.push([field, rules]);
      continue;
    }
    switch (field) {
      case "id": {
        const seg = validDocIdSegment(raw);
        if (seg !== null) {
          docId = seg;
          resourceId = seg;
        }
        break;
      }
      case "path": {
        if (typeof raw === "string") {
          const parsed = RulesPath.parse(raw);
          if (parsed.segments.length >= 2 && parsed.segments.length % 2 === 0 && !parsed.segments.includes(UNKNOWN_SEGMENT)) {
            resourceName = parsed;
          }
        }
        break;
      }
      case "ownerId":
        if (raw === null || typeof raw === "string") ownerId = raw;
        break;
      case "sessionId":
        if (raw === null || typeof raw === "string") sessionId = raw;
        break;
      case "version":
        if (typeof rules === "bigint") version = rules;
        break;
      case "createdAt":
        if (typeof raw === "string") {
          const ts = RulesTimestamp.fromIso(raw);
          if (ts) createTime = ts;
        }
        break;
      case "updatedAt":
        if (typeof raw === "string") {
          const ts = RulesTimestamp.fromIso(raw);
          if (ts) updateTime = ts;
        }
        break;
    }
  }

  if (resourceName === UNKNOWN_RULES_VALUE && collectionPath !== null && docId !== null) {
    resourceName = RulesPath.parse(`${collectionPath}/${docId}`);
  }

  const flamingo = RulesMap.of(
    {
      owner_id: ownerId,
      session_id: sessionId,
      version,
      create_time: createTime,
      update_time: updateTime,
    },
    { partial: true },
  );

  const resource = RulesMap.of(
    {
      data: buildPartialDataMap(dataEntries),
      id: resourceId,
      __name__: resourceName,
      flamingo,
    },
    { partial: true },
  );

  return { resource, docId };
}

function unconstrainedProbe(): QueryProbe {
  return assignmentToProbe(new Map(), null);
}

/**
 * Build mathematically sound static probe `resource` values from a query's `where` clause.
 * Every probe carries only exact equality constraints guaranteed to hold on every matching document;
 * unconstrained fields remain unknown (partial maps / `UNKNOWN_VALUE`).
 */
export function buildQueryProbeResources(
  where?: QueryWhere,
  collectionPath: string | null = null,
): QueryProbe[] {
  const branches = extractBranches(where);
  const probes: QueryProbe[] = [];

  for (const branch of branches) {
    const assignments = expandBranchAssignments(branch);
    for (const assignment of assignments) {
      probes.push(assignmentToProbe(assignment, collectionPath));
      if (probes.length > MAX_QUERY_PROBES) {
        return [unconstrainedProbe()];
      }
    }
  }

  return probes.length > 0 ? probes : [unconstrainedProbe()];
}

/**
 * Extract the exact string values a `where` clause constrains `field` to across all branches.
 * Branches that do not constrain `field` to exact string(s) contribute `null` (unconstrained).
 */
export function extractQueryStringFieldValues(where: QueryWhere | undefined, field: string): Array<string | null> {
  const branches = extractBranches(where);
  const values: Array<string | null> = [];
  let sawUnconstrained = false;

  for (const branch of branches) {
    const constrained = branch.get(field);
    if (!constrained || constrained.raw.some((v) => typeof v !== "string")) {
      sawUnconstrained = true;
      continue;
    }
    for (const raw of constrained.raw) {
      const text = raw as string;
      if (!values.includes(text)) values.push(text);
    }
  }

  if (sawUnconstrained || values.length === 0) {
    values.push(null);
  }
  return values;
}
