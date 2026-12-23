import { FlamingoError } from "./errors.ts";

/** What is wrong with `unknown` fields, naming the ones there are. Free of schema code, for browser bundles. */
export function unknownFieldsIssue(unknown: readonly string[], known: readonly string[]): string {
  const quoted = unknown.map((field) => `'${field}'`).join(", ");
  return `Unknown field${unknown.length > 1 ? "s" : ""} ${quoted} (it takes ${known.join(", ")})`;
}

/**
 * Refuse fields that `what` does not have. Dropping them instead would answer another question
 * than the caller asked: a misspelled filter returns everything, a misspelled order any order.
 */
export function validateKnownFields(value: object, known: readonly string[], what: string): void {
  const unknown = Object.keys(value).filter((field) => !known.includes(field));
  if (unknown.length > 0) {
    throw new FlamingoError("INVALID_QUERY", `Invalid arguments to ${what}: ${unknownFieldsIssue(unknown, known)}.`, {
      details: { unknownFields: unknown, knownFields: known },
      hint: `Rename or remove ${unknown.join(", ")} and retry.`,
    });
  }
}
