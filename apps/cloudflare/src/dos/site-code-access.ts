import { isDatabaseOwner } from "@flamingo/core";
import { FlamingoError, hasScope, type AuthContext } from "@flamingo/protocol";
import type { DbMeta } from "./database-lifecycle.ts";

/** Who may read a site's code (its Git repository and its builds), and who may change it. */
export class SiteCodeAccess {
  readonly #deps: { assertOrg(auth: AuthContext): DbMeta; hydrateAuth(auth: AuthContext): AuthContext };

  constructor(deps: { assertOrg(auth: AuthContext): DbMeta; hydrateAuth(auth: AuthContext): AuthContext }) {
    this.#deps = deps;
  }

  assertRead(auth: AuthContext): void {
    this.#deps.assertOrg(auth);
    this.#assertScope(auth, "data:read", "read this site's code");
  }

  /** Answers the caller with their roles on the site. */
  assertWrite(auth: AuthContext, action: string): AuthContext {
    this.#deps.assertOrg(auth);
    this.#assertScope(auth, "data:write", action);
    const hydrated = this.#deps.hydrateAuth(auth);
    if (!isDatabaseOwner(hydrated)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", `Only a database owner (or org admin) can ${action}.`, {
        hint: "Org members can clone and fetch; ask a database owner to push or grant you the 'owner' role.",
      });
    }
    return hydrated;
  }

  #assertScope(auth: AuthContext, scope: "data:read" | "data:write", action: string): void {
    if (hasScope(auth, scope)) return;
    throw new FlamingoError("FORBIDDEN_SCOPE", `This credential lacks the '${scope}' scope to ${action}.`, {
      details: { requiredScope: scope },
    });
  }
}
