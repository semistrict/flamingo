import { RESERVED_PAGES_COLLECTION, type UnindexedFieldsSpec } from "@flamingo/protocol";
import { prepareRulesBundle, type PreparedRulesBundle } from "./flamingo.ts";

/**
 * Rules every new database starts with: every member of the database's organization can read
 * every document (including the hosted site); only the database owner — and anyone they make a
 * developer — can write. Writes need no rule because owners and developers bypass Security Rules.
 */
export const DEFAULT_RULES_SOURCE = `// Every member of this database's organization can read every document,
// including the hosted site under /flamingo:pages.
// Writes need no rule: the database owner and developers bypass Security Rules,
// and everyone else is denied.
match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
}
`;

export const DEFAULT_UNINDEXED_FIELDS: readonly UnindexedFieldsSpec[] = [
  { match: `${RESERVED_PAGES_COLLECTION}/{pageId}`, fields: ["body"] },
];

export function defaultRulesBundle(): PreparedRulesBundle {
  const result = prepareRulesBundle({
    rules: DEFAULT_RULES_SOURCE,
    indexes: [],
    unindexedFields: DEFAULT_UNINDEXED_FIELDS,
  });
  if (!result.ok) {
    throw new Error(`Default rules failed to compile: ${JSON.stringify(result.diagnostics)}`);
  }
  return result.bundle;
}
