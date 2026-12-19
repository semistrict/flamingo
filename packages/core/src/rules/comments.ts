import { FlamingoError } from "@flamingo/protocol";
import { compileRules, type CompiledRules } from "./engine.ts";

/**
 * Built-in Security Rules for Flamingo Comments (`flamingo:comments`).
 *
 * Mutual distrust:
 *  - Hosted page scripts (`surface == null && actor_agent == null`) cannot write here.
 *  - Only the built-in Flamingo Shell Comments surface (`surface == "comments"`) OR a named
 *    MCP/CLI agent (`actor_agent.named == true`) may write.
 *  - Generic CLI placeholders like `flamingo-cli` (`actor_agent.named == false`) are rejected.
 *  - Replies are limited strictly to one level deep; reactions are per-user keyed by `uid`.
 */
export const COMMENTS_RULES_SOURCE = `
function isOrgMember() {
  return request.auth != null && request.auth.token.flamingo.org_member == true;
}

function isOwner() {
  return isOrgMember() && request.auth.token.flamingo.is_owner == true;
}

function isNamedAgent() {
  return request.auth != null
    && request.auth.token.flamingo.actor_agent != null
    && request.auth.token.flamingo.actor_agent.named == true;
}

function isAuthorizedWriter() {
  return isOrgMember() && (
    request.auth.token.flamingo.surface == "comments"
    || isNamedAgent()
  );
}

function validAuthor() {
  return request.resource.data.author is map
    && request.resource.data.author.id == request.auth.uid
    && request.resource.data.author.isOwner == request.auth.token.flamingo.is_owner
    && (request.auth.token.flamingo.actor_agent == null
        || request.resource.data.author.agentName == request.auth.token.flamingo.actor_agent.name);
}

match /flamingo:comments/{threadId} {
  allow read: if isOrgMember();
  allow create: if isAuthorizedWriter() && validAuthor();
  allow update: if isAuthorizedWriter() && (
    (isOwner() && request.resource.data.author == resource.data.author)
    || (resource.flamingo.owner_id == request.auth.uid
        && request.resource.data.author == resource.data.author)
    || request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'resolvedBy', 'resolvedAt'])
  );
  allow delete: if isAuthorizedWriter() && (
    isOwner() || resource.flamingo.owner_id == request.auth.uid
  );
}

match /flamingo:comments/{threadId}/replies/{replyId} {
  allow read: if isOrgMember();
  allow create: if isAuthorizedWriter() && validAuthor();
  allow update: if isAuthorizedWriter() && (
    (isOwner() && request.resource.data.author == resource.data.author)
    || (resource.flamingo.owner_id == request.auth.uid
        && request.resource.data.author == resource.data.author)
  );
  allow delete: if isAuthorizedWriter() && (
    isOwner() || resource.flamingo.owner_id == request.auth.uid
  );
}

match /flamingo:comments/{threadId}/reactions/{uid} {
  allow read: if isOrgMember();
  allow create, update, delete: if isAuthorizedWriter() && request.auth.uid == uid;
}

match /flamingo:comments/{threadId}/replies/{replyId}/reactions/{uid} {
  allow read: if isOrgMember();
  allow create, update, delete: if isAuthorizedWriter() && request.auth.uid == uid;
}
`.trim();

let cachedCompiledCommentsRules: CompiledRules | null = null;

/** Compiled built-in Security Rules for `flamingo:comments` (cached per isolate). */
export function compiledCommentsRules(): CompiledRules {
  if (cachedCompiledCommentsRules) return cachedCompiledCommentsRules;
  const result = compileRules(COMMENTS_RULES_SOURCE);
  if (!result.ok) {
    throw new FlamingoError(
      "INTERNAL_ERROR",
      `Built-in flamingo:comments rules failed to compile: ${result.diagnostics.map((d) => d.message).join("; ")}`,
    );
  }
  cachedCompiledCommentsRules = result.rules;
  return cachedCompiledCommentsRules;
}
