import type { AuthContext } from "./types.ts";

/**
 * Whether a caller's credential carries `scope` (`*` carries every scope). Session viewers hold
 * `*`; a restricted token stays restricted whatever its principal's roles.
 */
export function hasScope(auth: Pick<AuthContext, "scopes">, scope: string): boolean {
  return auth.scopes.includes("*") || auth.scopes.includes(scope);
}

/** The scopes every organization member's credentials may carry (MCP tools, OAuth clients, API keys). */
export const FLAMINGO_MCP_SCOPES = [
  "org:read",
  "db:manage",
  "rules:read",
  "rules:write",
  "data:read",
  "data:write",
  "assets:write",
  "sessions:write",
  "billing:read",
] as const;

/** Scopes reserved for organization admins. */
export const FLAMINGO_ADMIN_SCOPES = ["org:manage"] as const;

/** Earlier names of current scopes, still carried by credentials issued before the rename. */
const RENAMED_SCOPES: Readonly<Record<string, string>> = { "tenant:read": "org:read" };

/** `scopes` with every renamed scope replaced by its current name (deduplicated, order kept). */
export function normalizeScopes(scopes: readonly string[]): string[] {
  return [...new Set(scopes.map((scope) => RENAMED_SCOPES[scope] ?? scope))];
}
