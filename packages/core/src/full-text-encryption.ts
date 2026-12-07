import {
  FlamingoError,
  type FullTextEncryptionReport,
  type FullTextFieldsEntry,
  type FullTextFieldsSpec,
  type RulesDiagnostic,
} from "@flamingo/protocol";
import { describeScope, templateMayMatchScope, type QueryScope } from "./indexing.ts";

/**
 * Full-text search in a database, which always encrypts its data. A full-text index needs the
 * words of the fields it indexes in plaintext, so a `fullTextFields` entry is accepted only when
 * its owner explicitly allowlists it with `unencrypted: true`: rules without the marker are
 * refused ({@link fullTextMarkerDiagnostics}, part of validating any rules bundle), and rules
 * stored before every database encrypted get the marker when their database starts encrypting
 * ({@link markFullTextFieldsUnencrypted}), so every entry a database holds carries it.
 *
 * The index keeps an allowlisted field's text as written (a string, or the strings of an array
 * joined by spaces), together with the document path, collection and field name: what matching
 * needs anyway, since phrase queries need every token and its position, which spell out the text
 * (only case, punctuation and accents would stay hidden without the original). Nothing else of
 * the document reaches it: not its other fields, not a value that is neither a string nor an
 * array of strings, and nothing of documents the entry's `match` does not cover.
 */

const MARKER = "`unencrypted: true`";

function entriesOf(specs: readonly FullTextFieldsSpec[]): FullTextFieldsEntry[] {
  return specs.map((spec, index) => ({ index, match: spec.match, fields: [...spec.fields] }));
}

function describe(list: readonly FullTextFieldsEntry[]): string {
  return list.map((e) => `${e.match} (${e.fields.join(", ")})`).join("; ");
}

/**
 * Diagnostics for every `fullTextFields` entry without `unencrypted: true`, each saying exactly
 * what to add (`where` names the file or bundle the entries come from, for messages outside a
 * database, e.g. a project file).
 */
export function fullTextMarkerDiagnostics(specs: readonly FullTextFieldsSpec[], where = "fullTextFields"): RulesDiagnostic[] {
  return specs.flatMap((spec, index) =>
    spec.unencrypted === true
      ? []
      : [
          {
            message:
              `${where}.${index} ('${spec.match}'): a full-text index stores the text of the fields it indexes unencrypted, ` +
              `and every database encrypts its data, so each entry must allowlist its fields explicitly. ` +
              `Add "unencrypted": true to this entry to store ${spec.fields.map((f) => `'${f}'`).join(", ")} unencrypted for search, ` +
              "or remove the entry.",
          },
        ],
  );
}

/**
 * Give every `fullTextFields` entry of a stored rules bundle (as JSON, possibly written before
 * every database encrypted its data) the `unencrypted: true` marker it lacks, keeping exactly what
 * it indexed: its database has indexed those fields in plaintext all along, and its search keeps
 * working with the same exposure. Returns the bundle and the entries that were marked (empty when
 * none needed it, the bundle then unchanged).
 */
export function markFullTextFieldsUnencrypted<T>(bundle: T): { bundle: T; marked: FullTextFieldsEntry[] } {
  const raw = bundle as { fullTextFields?: unknown };
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.fullTextFields)) return { bundle, marked: [] };
  const marked: FullTextFieldsEntry[] = [];
  const fullTextFields = raw.fullTextFields.map((spec: unknown, index: number) => {
    const entry = spec as Partial<FullTextFieldsSpec> | null;
    if (!entry || typeof entry !== "object" || entry.unencrypted === true) return spec;
    marked.push({ index, match: String(entry.match), fields: Array.isArray(entry.fields) ? entry.fields.map(String) : [] });
    return { ...entry, unencrypted: true };
  });
  return marked.length === 0 ? { bundle, marked } : { bundle: { ...raw, fullTextFields } as T, marked };
}

/**
 * What a database does with `specs`: the fields it stores unencrypted for search, and what
 * Flamingo itself changed in its entries when the database started encrypting (`upgrade`: entries
 * it marked, and inactive ones it removed). `undefined` when there is nothing to report.
 */
export function fullTextEncryptionReport(
  specs: readonly FullTextFieldsSpec[],
  upgrade: { marked?: readonly FullTextFieldsEntry[]; removed?: readonly FullTextFieldsEntry[] } = {},
): FullTextEncryptionReport | undefined {
  const marked = upgrade.marked ?? [];
  const removed = upgrade.removed ?? [];
  if (specs.length === 0 && removed.length === 0) return undefined;
  const unencrypted = entriesOf(specs);
  const sentences = [];
  if (unencrypted.length > 0) {
    sentences.push(
      `This database encrypts its data, except the text of these fields, which its full-text index stores unencrypted so they can be searched: ${describe(unencrypted)}.`,
    );
  }
  if (marked.length > 0) {
    sentences.push(
      `Flamingo added ${MARKER} to ${marked.map((e) => `fullTextFields.${e.index}`).join(", ")} when this database started encrypting its data, ` +
        "so search keeps working with exactly the text it indexed before; remove an entry (or some of its fields) to stop storing that text unencrypted.",
    );
  }
  if (removed.length > 0) {
    sentences.push(
      `Flamingo removed full-text entries without ${MARKER} that this database ignored (nothing was indexed for them): ${describe(removed)}. ` +
        `Add them back with ${MARKER} to search those fields, stored unencrypted.`,
    );
  }
  const copy = (list: readonly FullTextFieldsEntry[]) => list.map((e) => ({ ...e, fields: [...e.fields] }));
  return {
    unencrypted,
    ...(marked.length > 0 ? { marked: copy(marked) } : {}),
    ...(removed.length > 0 ? { removed: copy(removed) } : {}),
    notice: sentences.join(" "),
  };
}

/**
 * Refuse a full-text search the index cannot answer: one naming a field no entry covering the
 * scope declares, and one on a scope no entry covers at all.
 */
export function assertFullTextSearchable(
  specs: readonly FullTextFieldsSpec[],
  scope: QueryScope,
  fields: readonly string[] | undefined,
): void {
  const allowlisted = [...new Set(entriesOf(specs).filter((e) => templateMayMatchScope(e.match, scope)).flatMap((e) => e.fields))].sort();
  const where = describeScope(scope);
  const named = fields && fields.length > 0 ? fields : null;
  if (named) {
    const missing = named.filter((f) => !allowlisted.includes(f));
    if (missing.length > 0) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Full-text search on ${where} names fields no fullTextFields entry covering it declares: ${missing.join(", ")}.`,
        {
          details: { fields: missing, allowlistedFields: allowlisted },
          hint:
            `Add a fullTextFields entry with ${MARKER} for ${missing.join(", ")} to store them unencrypted for search` +
            (allowlisted.length > 0 ? `, or search only allowlisted fields (${allowlisted.join(", ")})` : "") +
            "; or filter with `where`, or use vector search.",
        },
      );
    }
    return;
  }
  if (allowlisted.length === 0) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Full-text search is not available on ${where}: no fullTextFields entry covers it.`,
      {
        details: { allowlistedFields: [] },
        hint:
          `Add a fullTextFields entry with ${MARKER} to store its fields unencrypted for search (see the encryption guide), ` +
          "or filter with `where` instead (an equality on an indexedFields field is index-served), or use vector search, which works on encrypted data.",
      },
    );
  }
}
