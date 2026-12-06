import {
  matchPathTemplate,
  type FullTextFieldsSpec,
  type IndexedFieldsSpec,
  type VectorFieldSpec,
  type VectorFieldsSpec,
} from "@flamingo/protocol";

/** Per-path field settings of a rules bundle, resolved by matching each spec's `match` template. */

function matching<T extends { match: string }>(specs: readonly T[], docPath: string): T[] {
  return specs.filter((spec) => matchPathTemplate(spec.match, docPath) !== null);
}

/** Fields equality-indexed for a document path. */
export function indexedFieldsFor(specs: readonly IndexedFieldsSpec[], docPath: string): string[] {
  return [...new Set(matching(specs, docPath).flatMap((spec) => spec.fields))];
}

/** Fields indexed for full-text search for a document path. */
export function fullTextFieldsFor(specs: readonly FullTextFieldsSpec[], docPath: string): string[] {
  return [...new Set(matching(specs, docPath).flatMap((spec) => spec.fields))];
}

/** Vector-indexed fields (field → dimensions/metric) for a document path; later specs win. */
export function vectorFieldsFor(specs: readonly VectorFieldsSpec[], docPath: string): Record<string, VectorFieldSpec> {
  return Object.assign({}, ...matching(specs, docPath).map((spec) => spec.fields)) as Record<string, VectorFieldSpec>;
}
