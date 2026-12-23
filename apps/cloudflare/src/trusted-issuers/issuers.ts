import type { AuthContext } from "@flamingo/protocol";
import { FlamingoError } from "@flamingo/protocol";
import { getSignInIssuerUrl } from "../sign-in/index.ts";
import type { Env } from "../env.ts";

/**
 * Issuers this deployment trusts to vouch for people (`TRUSTED_ISSUERS`): apps whose own users see
 * and make Flamingo pages without ever signing in to Flamingo. Every id an issuer can name is
 * derived from its own address (`identity-ids.ts`), so it reaches only organizations of its own,
 * never one of Bouncer's or of another issuer.
 */

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const parsed = new Map<string, ReadonlySet<string>>();

export function trustedIssuers(env: Env): ReadonlySet<string> {
  const raw = env.TRUSTED_ISSUERS ?? "";
  const signInIssuer = getSignInIssuerUrl(env);
  const key = `${raw}\n${signInIssuer}`;
  let issuers = parsed.get(key);
  if (!issuers) {
    const entries = raw.split(",").map((entry) => entry.trim()).filter(Boolean);
    const usable = entries.filter((entry) => isUsableIssuer(entry) && entry !== signInIssuer);
    for (const entry of entries) {
      if (!usable.includes(entry)) console.error(`TRUSTED_ISSUERS: ignoring '${entry}': not an https origin of its own.`);
    }
    parsed.set(key, (issuers = new Set(usable)));
  }
  return issuers;
}

/** An origin exactly as its tokens' `iss` has it (no path, no trailing slash), over https unless on this machine. */
function isUsableIssuer(issuer: string): boolean {
  if (!URL.canParse(issuer)) return false;
  const { protocol, hostname, origin } = new URL(issuer);
  return origin === issuer && (protocol === "https:" || (protocol === "http:" && LOOPBACK_HOSTS.has(hostname)));
}

/** Whether a trusted issuer vouches for this caller, so that they have no Flamingo sign-in. */
export function isVouchedFor(env: Env, auth: Pick<AuthContext, "issuer">): boolean {
  return Boolean(auth.issuer) && trustedIssuers(env).has(auth.issuer!);
}

/**
 * Refuse, for someone a trusted issuer vouches for, what takes a browser signed in to Flamingo:
 * they have no Flamingo account to sign in with. `what` completes "... is not available".
 */
export function requireFlamingoSignIn(env: Env, auth: Pick<AuthContext, "issuer">, what: string): void {
  if (!isVouchedFor(env, auth)) return;
  const app = new URL(auth.issuer!).host;
  throw new FlamingoError("FORBIDDEN_SCOPE", `${what} is not available to organizations that come from ${app}.`, {
    details: { issuer: auth.issuer },
    hint: `It needs a Flamingo page to sign in to, and members of this organization sign in to ${app} only.`,
  });
}
