import { compileRules, type CompiledRules } from "./engine.ts";

/**
 * What holds for the documents a site's own rules say nothing about, and so for all of them in a
 * site without `flamingo.rules`: the organization reads, the site's editors write. Owners bypass
 * Security Rules, so nothing here is about them.
 */
export const DEFAULT_RULES_SOURCE = `// Every member of the site's organization reads every document.
// The site's editors write them. So do its owners, who bypass Security Rules.
match /{document=**} {
  allow read: if request.auth != null && request.auth.token.flamingo.org_member == true;
  allow write: if request.auth != null && 'editor' in request.auth.token.flamingo.roles;
}
`;

let compiled: CompiledRules | null = null;

/** The compiled defaults (once per isolate). */
export function defaultRules(): CompiledRules {
  if (compiled) return compiled;
  const result = compileRules(DEFAULT_RULES_SOURCE);
  if (!result.ok) throw new Error(`Default rules failed to compile: ${JSON.stringify(result.diagnostics)}`);
  return (compiled = result.rules);
}
