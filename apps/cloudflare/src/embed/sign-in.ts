import { doNames, FlamingoError, parseEmbedOrigin, type AuthContext } from "@flamingo/protocol";
import type { EmbedSignInAnswer } from "../dos/org-embed-sign-ins.ts";
import type { Env } from "../env.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import { issueEmbedGrant } from "./grants.ts";
import type { EmbedSignInPoll, EmbedSignInStart } from "./wire.ts";

/**
 * Signing in from inside another app. The frame has no cookies to rely on, and the window it opens
 * may be another browser altogether (a desktop app opens the system's), so the two never talk:
 *
 * 1. the frame asks for a sign-in ({@link startEmbedSignIn}) and shows its code;
 * 2. the viewer opens the approval page, signs in there if needed, sees the app's origin and the
 *    same code, and allows or refuses it ({@link answerEmbedSignIn});
 * 3. the frame, polling with a secret only it holds, collects its grant ({@link pollEmbedSignIn}).
 *
 * The approval link alone gives nothing away, and the code tells the viewer that the request is
 * the one on their screen, not one someone else sent them.
 */
export const EMBED_SIGN_IN_TTL_MS = 10 * 60 * 1000;
export const EMBED_APPROVE_PATH = "/embed/approve";

/** Easy to compare by eye: no vowels, and no characters that look alike. */
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

export interface EmbedSignInRequest {
  id: string;
  orgId: string;
  origin: string;
  code: string;
  exp: number;
}

function signInCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(64));
  // Bytes past the last whole multiple would favour the alphabet's first letters.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  const letters = [...bytes].filter((b) => b < limit).slice(0, 6).map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]);
  return `${letters.slice(0, 3).join("")}-${letters.slice(3).join("")}`;
}

export async function startEmbedSignIn(
  env: Env,
  input: { orgId: string; origin: unknown },
  primaryOrigin: string,
): Promise<EmbedSignInStart> {
  const origin = parseEmbedOrigin(input.origin);
  if (!origin) throw new FlamingoError("INVALID_QUERY", "'origin' must be the embedding app's origin.");
  const request: EmbedSignInRequest = {
    id: crypto.randomUUID(),
    orgId: input.orgId,
    origin,
    code: signInCode(),
    exp: Date.now() + EMBED_SIGN_IN_TTL_MS,
  };
  const [approval, pollToken] = await Promise.all([
    sealJson(env, "embed-request", request),
    sealJson(env, "embed-poll", request),
  ]);
  const approveUrl = new URL(EMBED_APPROVE_PATH, primaryOrigin);
  approveUrl.searchParams.set("request", approval);
  return { pollToken, approveUrl: approveUrl.toString(), code: request.code, expiresAt: request.exp };
}

/** The request an approval link stands for, or `null` once it expired. */
export async function readEmbedSignInRequest(env: Env, sealed: string | null): Promise<EmbedSignInRequest | null> {
  const request = sealed ? await unsealJson<EmbedSignInRequest>(env, "embed-request", sealed) : null;
  return request && request.exp > Date.now() ? request : null;
}

export async function answerEmbedSignIn(env: Env, request: EmbedSignInRequest, answer: EmbedSignInAnswer): Promise<void> {
  await env.ORG_DO.getByName(doNames.org(request.orgId)).answerEmbedSignIn(request.id, answer, request.exp);
}

export async function pollEmbedSignIn(env: Env, pollToken: unknown): Promise<EmbedSignInPoll> {
  const request = typeof pollToken === "string" ? await unsealJson<EmbedSignInRequest>(env, "embed-poll", pollToken) : null;
  if (!request) throw new FlamingoError("INVALID_QUERY", "'pollToken' is not one this sign-in was started with.");
  if (request.exp <= Date.now()) return { status: "expired" };
  const org = env.ORG_DO.getByName(doNames.org(request.orgId));
  const answer = (await org.collectEmbedSignIn(request.id)) as EmbedSignInAnswer | null;
  if (!answer) return { status: "pending" };
  if (answer.status !== "approved") return { status: answer.status };
  const [granted, orgSlug] = await Promise.all([
    issueEmbedGrant(env, answer.auth as AuthContext, request.origin),
    org.getOrgSlug(),
  ]);
  return { status: "approved", ...granted, orgId: request.orgId, orgSlug };
}
