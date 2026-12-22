import { sha256Hex } from "@flamingo/core";

/**
 * Flamingo's ids for people and organizations other systems vouch for. Derived from the issuer and
 * its own id for them, so nothing has to be looked up, and no issuer can name another's.
 */

/** The user an issuer calls `subject`. */
export async function deriveUserId(issuer: string, subject: string): Promise<string> {
  return `usr_${(await sha256Hex(`${issuer}|${subject}`)).slice(0, 24)}`;
}

/**
 * The organization of an issuer's workspace (`org|<id>`; Bouncer also has `personal|<sub>` and
 * `agent|<sub>`). The `tnt_` prefix dates from when organizations were called tenants; it stays because the
 * id names the org's stored data, so a new prefix would start every organization over empty.
 */
export async function deriveOrgId(issuer: string, workspace: string): Promise<string> {
  return `tnt_${(await sha256Hex(`${issuer}|${workspace}`)).slice(0, 20)}`;
}
