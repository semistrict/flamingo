import { errors as joseErrors, jwtVerify, type JWTPayload } from "jose";
import { z } from "zod";
import { EMBED_LIMITS, FlamingoError } from "@flamingo/protocol";
import type { Vouched } from "../dos/org-oauth/types.ts";
import type { Env } from "../env.ts";
import { deriveOrgId, deriveUserId } from "../identity-ids.ts";
import { decodeJwtPayloadUnsafe } from "../auth/tokens.ts";
import { trustedIssuers } from "./issuers.ts";
import { issuerKeys } from "./keys.ts";

/**
 * Assertions: short-lived JWTs in which a trusted issuer says who someone is and which of its
 * organizations they act in (docs/auth-and-sessions.md, "Trusted issuers"). Each is made for one
 * use, its audience, and is refused for any other.
 */

/** What an assertion is for: its `aud` is this path on the deployment's primary origin. */
export const EMBED_ASSERTION_PATH = "/v1/embed";
export const TOKEN_ASSERTION_PATH = "/oauth/token";

const MAX_AGE_SECONDS = 5 * 60;
const CLOCK_SKEW_SECONDS = 60;

const id = z.string().min(1).max(256);
const label = z.string().transform((text) => text.trim().slice(0, 200)).optional().catch(undefined);
const AssertionClaims = z.object({
  sub: id,
  iat: z.number(),
  name: label,
  org: z.object({ id, name: label, role: z.enum(["admin", "member"]) }),
});

/** A person as a trusted issuer vouches for them, under Flamingo's ids. */
export interface VouchedMember {
  issuer: string;
  /** The issuer's own id for them. */
  subject: string;
  userId: string;
  name: string | null;
  orgId: string;
  orgName: string | null;
  roles: string[];
  /** When the issuer said so, in Unix milliseconds. */
  assertedAt: number;
  /**
   * What Security Rules and signatures see of them (`request.auth.token`). Never their issuer's
   * organization: `org_id` is Bouncer's claim, and code that reads it asks Bouncer about it.
   */
  claims: Vouched["claims"];
}

/** The member `assertion` vouches for, once its signature, issuer, audience and age hold. */
export async function verifyAssertion(env: Env, assertion: unknown, audience: string): Promise<VouchedMember> {
  if (typeof assertion !== "string" || assertion.length === 0 || assertion.length > EMBED_LIMITS.assertionChars) {
    throw refused(`it must be a JWT of at most ${EMBED_LIMITS.assertionChars} characters`);
  }
  // Read before it is verified, only to choose among the listed issuers: nothing else is ever fetched.
  const issuer = decodeJwtPayloadUnsafe(assertion)?.iss;
  if (typeof issuer !== "string" || !trustedIssuers(env).has(issuer)) throw refused("its issuer is not trusted here");

  const payload = await verifySignature(assertion, issuer, audience);
  const claims = AssertionClaims.safeParse(payload);
  if (!claims.success) throw refused(`'${claims.error.issues[0]?.path.join(".")}' is missing or malformed`);
  const { sub, iat, name, org } = claims.data;
  const [userId, orgId] = await Promise.all([deriveUserId(issuer, sub), deriveOrgId(issuer, `org|${org.id}`)]);
  return {
    issuer,
    subject: sub,
    userId,
    name: name || null,
    orgId,
    orgName: org.name || null,
    roles: org.role === "admin" ? ["member", "admin"] : ["member"],
    assertedAt: iat * 1000,
    claims: { sub, ...(name ? { name } : {}) },
  };
}

async function verifySignature(assertion: string, issuer: string, audience: string): Promise<JWTPayload> {
  try {
    const { payload, protectedHeader } = await jwtVerify(assertion, issuerKeys(issuer), {
      issuer,
      audience,
      typ: "JWT",
      algorithms: ["EdDSA"],
      requiredClaims: ["exp", "iat", "sub"],
      maxTokenAge: MAX_AGE_SECONDS,
      clockTolerance: CLOCK_SKEW_SECONDS,
    });
    if (!protectedHeader.kid) throw refused("it names no key ('kid')");
    // One for several audiences could be passed on from the use it was made for to another.
    if (typeof payload.aud !== "string") throw refused("'aud' must be a single audience");
    return payload;
  } catch (err) {
    if (err instanceof FlamingoError) throw err;
    if (err instanceof joseErrors.JWTExpired) {
      throw new FlamingoError("TOKEN_EXPIRED", "The assertion has expired.", { hint: "Ask its issuer for a new one." });
    }
    // Its key set is not one (`JOSEError` itself: not even JSON).
    if (err instanceof joseErrors.JWKSInvalid || (err as { code?: unknown } | null)?.code === "ERR_JOSE_GENERIC") {
      throw new FlamingoError("UPSTREAM_UNAVAILABLE", `The keys of ${issuer} could not be read.`);
    }
    throw refused(err instanceof Error ? err.message : "it could not be verified");
  }
}

function refused(why: string): FlamingoError {
  return new FlamingoError("UNAUTHENTICATED", `The assertion was refused: ${why}.`, {
    hint: "Ask its issuer for a new one, made for this use (see 'Trusted issuers' in the auth docs).",
  });
}
