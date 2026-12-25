import { FlamingoError } from "./errors.ts";
import { MAX_IN_ITEMS, MAX_OR_BRANCHES } from "./limits.ts";
import { isValueMarker } from "./references.ts";
import type { FilterOperator } from "./types.ts";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Keep the browser and record matcher independent of schema code.
function operatorIssue(op: keyof FilterOperator, value: unknown): string | undefined {
  switch (op) {
    case "$eq":
    case "$ne":
    case "$contains":
      return;
    case "$in":
    case "$nin":
    case "$notIn":
    case "$containsAny":
      if (Array.isArray(value) && value.length <= MAX_IN_ITEMS) return;
      return `${op} requires an array of at most ${MAX_IN_ITEMS} items`;
    case "$gt":
    case "$gte":
    case "$lt":
    case "$lte":
      if (typeof value === "string" || Number.isFinite(value)) return;
      return `${op} requires a number or string`;
    case "$exists":
      if (typeof value === "boolean") return;
      return "$exists requires a boolean";
    case "$startsWith":
      if (typeof value === "string") return;
      return "$startsWith requires a string";
    default:
      return `Unsupported query operator '${op}'`;
  }
}

/** Check every branch before matching, including those a short circuit would skip. */
export function queryWhereIssue(where: unknown, depth = 0): string | undefined {
  if (!isObject(where)) return "Expected a query filter object";
  if (depth > 64) return "Query filters may nest at most 64 logical operators";
  for (const [field, condition] of Object.entries(where)) {
    if (field === "$and" || field === "$or") {
      if (!Array.isArray(condition) || !condition.length || condition.length > MAX_OR_BRANCHES) {
        return `${field} must be an array of 1..${MAX_OR_BRANCHES} clauses`;
      }
      for (const clause of condition) {
        const issue = queryWhereIssue(clause, depth + 1);
        if (issue) return `${field}: ${issue}`;
      }
    } else if (field.startsWith("$")) {
      return `Unsupported query operator '${field}'`;
    } else if (isObject(condition) && !isValueMarker(condition) && Object.keys(condition).some((key) => key.startsWith("$"))) {
      for (const [op, value] of Object.entries(condition)) {
        const issue = operatorIssue(op as keyof FilterOperator, value);
        if (issue) return `${field}: ${issue}`;
      }
    }
  }
}

export function validateQueryWhere(where: unknown): void {
  if (where === undefined) return;
  const issue = queryWhereIssue(where);
  if (issue) throw new FlamingoError("INVALID_QUERY", issue);
}
