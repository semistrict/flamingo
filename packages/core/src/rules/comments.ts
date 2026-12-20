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
    && (request.auth.token.flamingo.actor_agent != null
        || !('agentName' in request.resource.data.author)
        || request.resource.data.author.agentName == null);
}

function validResolvedBy() {
  return !('resolvedBy' in request.resource.data)
    || request.resource.data.resolvedBy == null
    || (request.resource.data.resolvedBy is map
        && request.resource.data.resolvedBy.id == request.auth.uid);
}

function validThreadRoute() {
  return request.resource.data.route is string
    && request.resource.data.route.matches('^/[A-Za-z0-9._~/-]*$')
    && !request.resource.data.route.matches('.*[.][.].*')
    && !request.resource.data.route.matches('.*//.*');
}

function validReaction() {
  return request.resource.data.keys().hasOnly(['emojis'])
    && request.resource.data.emojis is list
    && request.resource.data.emojis.size() <= 20;
}

match /flamingo:comments/{document=**} {
  allow read: if isOrgMember();
}

match /flamingo:comments/{threadId} {
  allow read: if isOrgMember();
  allow create: if isAuthorizedWriter() && validAuthor() && validThreadRoute() && validResolvedBy();
  allow update: if (
    isAuthorizedWriter()
    && resource.flamingo.owner_id == request.auth.uid
    && request.resource.data.author == resource.data.author
    && validThreadRoute()
    && (
      validResolvedBy()
      || ('resolvedBy' in resource.data && request.resource.data.resolvedBy == resource.data.resolvedBy)
    )
  ) || (
    (isAuthorizedWriter() || isOwner())
    && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'resolvedBy', 'resolvedAt'])
    && validResolvedBy()
  );
  allow delete: if isOwner() || (isAuthorizedWriter() && resource.flamingo.owner_id == request.auth.uid);
}

match /flamingo:comments/{threadId}/replies/{replyId} {
  allow read: if isOrgMember();
  allow create: if isAuthorizedWriter() && validAuthor();
  allow update: if isAuthorizedWriter()
    && resource.flamingo.owner_id == request.auth.uid
    && request.resource.data.author == resource.data.author;
  allow delete: if isOwner() || (isAuthorizedWriter() && resource.flamingo.owner_id == request.auth.uid);
}

match /flamingo:comments/{threadId}/reactions/{uid} {
  allow read: if isOrgMember();
  allow create, update: if isAuthorizedWriter() && request.auth.uid == uid && validReaction();
  allow delete: if isOwner() || (isAuthorizedWriter() && request.auth.uid == uid);
}

match /flamingo:comments/{threadId}/replies/{replyId}/reactions/{uid} {
  allow read: if isOrgMember();
  allow create, update: if isAuthorizedWriter() && request.auth.uid == uid && validReaction();
  allow delete: if isOwner() || (isAuthorizedWriter() && request.auth.uid == uid);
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
