import type { AuthContext } from "@flamingo/protocol";

/**
 * Flamingo acting on a site for itself, with nobody signed in (a scheduled run, an import): trusted
 * like an owner's service key, so Security Rules do not apply. `uid` starts with `sys_`.
 */
export function serviceAuth(input: {
  orgId: string;
  uid: `sys_${string}`;
  name: string;
  scopes: AuthContext["scopes"];
}): AuthContext {
  return {
    orgId: input.orgId,
    principalType: "service",
    uid: input.uid,
    issuer: null,
    member: null,
    siteRoles: ["owner"],
    agent: null,
    session: null,
    claims: { name: input.name, actorType: "system" },
    scopes: input.scopes,
    bindingId: null,
  };
}
