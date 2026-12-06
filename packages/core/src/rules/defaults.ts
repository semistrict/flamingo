import {
  RESERVED_COMMENT_REPLIES_SUBCOLLECTION,
  RESERVED_COMMENTS_COLLECTION,
  RESERVED_PAGES_COLLECTION,
  type UnindexedFieldsSpec,
} from "@flamingo/protocol";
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

/**
 * Security Rules snippet appended when the built-in `comments` add-on is enabled.
 * Org members can read, post, reply, react, and resolve threads; only the comment's creator
 * (or a database owner/developer, who bypasses rules) may edit text or delete comments.
 */
export const COMMENTS_RULES_SNIPPET = `
// Flamingo Comments add-on: org members can read, comment, reply, react, and resolve threads.
match /${RESERVED_COMMENTS_COLLECTION}/{threadId} {
  allow read, create, update: if request.auth != null && request.auth.token.flamingo.org_member == true;
  allow delete: if request.auth != null && resource.flamingo.owner_id == request.auth.uid;
}
match /${RESERVED_COMMENTS_COLLECTION}/{threadId}/${RESERVED_COMMENT_REPLIES_SUBCOLLECTION}/{replyId} {
  allow read, create, update: if request.auth != null && request.auth.token.flamingo.org_member == true;
  allow delete: if request.auth != null && resource.flamingo.owner_id == request.auth.uid;
}
`;

export const DEFAULT_UNINDEXED_FIELDS: readonly UnindexedFieldsSpec[] = [
  { match: `${RESERVED_PAGES_COLLECTION}/{pageId}`, fields: ["body"] },
];

export function defaultRulesBundle(opts?: { comments?: boolean }): PreparedRulesBundle {
  const rules = opts?.comments
    ? `${DEFAULT_RULES_SOURCE}${COMMENTS_RULES_SNIPPET}`
    : DEFAULT_RULES_SOURCE;
  const result = prepareRulesBundle({
    rules,
    indexes: [],
    unindexedFields: DEFAULT_UNINDEXED_FIELDS,
  });
  if (!result.ok) {
    throw new Error(`Default rules failed to compile: ${JSON.stringify(result.diagnostics)}`);
  }
  return result.bundle;
}
