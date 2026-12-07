import {
  FlamingoError,
  type FullTextEncryptionReport,
  type FullTextFieldsEntry,
  type FullTextFieldsSpec,
  type RulesDiagnostic,
} from "@flamingo/protocol";
import { describeScope, templateMayMatchScope, type QueryScope } from "./indexing.ts";

/**
 * Full-text search in a database that encrypts its data. A full-text index needs the words of
 * the fields it indexes in plaintext, so such a database indexes only the `fullTextFields` entries
 * its owner explicitly allowlisted with `unencrypted: true`; every other entry is inactive. In a
 * database that does not encrypt its data, every entry is indexed and the marker changes nothing.
 *
 * The index keeps an allowlisted field's text as written (a string, or the strings of an array
 * joined by spaces), together with the document path, collection and field name: what matching
 * needs anyway, since phrase queries need every token and its position, which spell out the text
 * (only case, punctuation and accents would stay hidden without the original). Nothing else of
 * the document reaches it: not its other fields, not a value that is neither a string nor an
 * array of strings, and nothing of documents the entry's `match` does not cover.
 */

const MARKER = "`unencrypted: true`";

/** Whether a database indexes a full-text entry: always, or when it encrypts its data, only one marked `unencrypted: true`. */
export function fullTextEntryActive(spec: FullTextFieldsSpec, encrypting: boolean): boolean {
  return !encrypting || spec.unencrypted === true;
}

/** The full-text entries a database indexes and searches. */
export function activeFullTextFields(specs: readonly FullTextFieldsSpec[], encrypting: boolean): FullTextFieldsSpec[] {
  return specs.filter((spec) => fullTextEntryActive(spec, encrypting));
}

/**
 * What the full-text index holds for these settings, comparable across bundles: the active
 * entries without their markers (adding the marker in a plain database changes no entry).
 */
export function fullTextIndexSettings(
  specs: readonly FullTextFieldsSpec[],
  encrypting: boolean,
): Array<{ match: string; fields: string[] }> {
  return activeFullTextFields(specs, encrypting).map(({ match, fields }) => ({ match, fields }));
}

function entries(specs: readonly FullTextFieldsSpec[], active: boolean): FullTextFieldsEntry[] {
  return specs.flatMap((spec, index) =>
    (spec.unencrypted === true) === active ? [{ index, match: spec.match, fields: [...spec.fields] }] : [],
  );
}

function describe(list: readonly FullTextFieldsEntry[]): string {
  return list.map((e) => `${e.match} (${e.fields.join(", ")})`).join("; ");
}

/**
 * For a database that encrypts its data, what it does with `specs`: the fields it stores
 * unencrypted for search and the entries it ignores. `undefined` for any other database, or
 * without full-text entries.
 */
export function fullTextEncryptionReport(
  specs: readonly FullTextFieldsSpec[],
  encrypting: boolean,
): FullTextEncryptionReport | undefined {
  if (!encrypting || specs.length === 0) return undefined;
  const unencrypted = entries(specs, true);
  const inactive = entries(specs, false);
  const sentences = [];
  if (unencrypted.length > 0) {
    sentences.push(
      `This database encrypts its data, except the text of these fields, which its full-text index stores unencrypted so they can be searched: ${describe(unencrypted)}.`,
    );
  }
  if (inactive.length > 0) {
    sentences.push(
      `Inactive full-text entries (not indexed, and searches that need them fail): ${describe(inactive)}. Re-apply the rules with ${MARKER} on them to store their fields unencrypted for search, or remove them.`,
    );
  }
  return { unencrypted, inactive, notice: sentences.join(" ") };
}

/** `rules_plan` / `rules_apply` diagnostics for a database that encrypts its data: every entry without the marker. */
export function fullTextEncryptionDiagnostics(specs: readonly FullTextFieldsSpec[]): RulesDiagnostic[] {
  return entries(specs, false).map((e) => ({
    message:
      `fullTextFields.${e.index} ('${e.match}'): this database encrypts its data, and a full-text index stores the text of ` +
      `its fields unencrypted. Add ${MARKER} to this entry to allowlist ${e.fields.map((f) => `'${f}'`).join(", ")} ` +
      "for search, stored unencrypted, or remove the entry.",
  }));
}

/** The hint of an `INVALID_RULES` error carrying {@link fullTextEncryptionDiagnostics}. */
export const FULL_TEXT_ENCRYPTION_RULES_HINT =
  `Add ${MARKER} to each fullTextFields entry whose fields may be stored unencrypted for search, or remove the entry; ` +
  "indexedFields and vectorFields keep working encrypted.";

/**
 * Refuse a full-text search a database that encrypts its data cannot answer completely from its
 * index, which holds only the allowlisted entries: one that needs an inactive entry that may
 * cover the scope (all fields, or a field named in `fields`), one naming a field no allowlisted
 * entry covering the scope declares, and one with no allowlisted field at all.
 */
export function assertEncryptedFullTextSearch(
  specs: readonly FullTextFieldsSpec[],
  scope: QueryScope,
  fields: readonly string[] | undefined,
): void {
  const reaching = (active: boolean) => entries(specs, active).filter((e) => templateMayMatchScope(e.match, scope));
  const allowlisted = [...new Set(reaching(true).flatMap((e) => e.fields))].sort();
  const named = fields && fields.length > 0 ? fields : null;
  const needed = reaching(false).filter((e) => !named || e.fields.some((f) => named.includes(f)));
  const where = describeScope(scope);
  if (needed.length > 0) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Full-text search on ${where} needs fullTextFields entries that are inactive in this database: ${describe(needed)}. ` +
        `It encrypts its data and indexes only entries marked ${MARKER}.`,
      {
        details: { inactiveFullTextFields: needed, allowlistedFields: allowlisted },
        hint:
          `Re-apply the rules (rules_apply) with ${MARKER} on ${needed.map((e) => `fullTextFields.${e.index}`).join(", ")} ` +
          "to store those fields unencrypted for search" +
          (allowlisted.length > 0 ? `, or search only allowlisted fields with search.fields (${allowlisted.join(", ")})` : "") +
          ".",
      },
    );
  }
  if (named) {
    const missing = named.filter((f) => !allowlisted.includes(f));
    if (missing.length > 0) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Full-text search on ${where} names fields that are not allowlisted for search in this database: ${missing.join(", ")}. ` +
          `It encrypts its data and indexes only fields of fullTextFields entries marked ${MARKER}.`,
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
      `Full-text search is not available on ${where}: this database encrypts its data, and no fullTextFields entry covering it is marked ${MARKER} (allowlisted to be stored unencrypted for search).`,
      {
        details: { allowlistedFields: [] },
        hint:
          `Add a fullTextFields entry with ${MARKER} to store its fields unencrypted for search (see the encryption guide), ` +
          "or filter with `where` instead (an equality on an indexedFields field is index-served), or use vector search, which works on encrypted data.",
      },
    );
  }
}
