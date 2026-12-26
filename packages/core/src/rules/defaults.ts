import { compileRules, type CompiledRules } from "./engine.ts";

/**
 * What holds where a site's own rules say nothing, and so everywhere in a site without
 * `flamingo.rules`. Rules only ever judge people who can open the site: Flamingo turns everyone else
 * away before any rule runs, so `if true` is all of those people, and never the public. Owners bypass
 * Security Rules, so nothing here is about them.
 */
export const DEFAULT_RULES_SOURCE = `// Everyone who can open the site reads every document, and uses its outside APIs and bindings.
// The site's editors write. So do its owners, who bypass Security Rules.
match /{document=**} {
  allow read, invoke: if true;
  allow write: if 'editor' in request.auth.token.flamingo.roles;
}
`;

/** The defaults from before there was one for `invoke`: only owners used outside APIs and bindings. */
const DEFAULTS_WITHOUT_INVOKE = `match /{document=**} {
  allow read: if true;
  allow write: if 'editor' in request.auth.token.flamingo.roles;
}
`;

const compiled = new Map<string, CompiledRules>();

/** The compiled defaults (once per isolate), without the one for `invoke` in sites from before it. */
export function defaultRules({ invoke }: { invoke: boolean }): CompiledRules {
  const source = invoke ? DEFAULT_RULES_SOURCE : DEFAULTS_WITHOUT_INVOKE;
  const known = compiled.get(source);
  if (known) return known;
  const result = compileRules(source);
  if (!result.ok) throw new Error(`Default rules failed to compile: ${JSON.stringify(result.diagnostics)}`);
  compiled.set(source, result.rules);
  return result.rules;
}
