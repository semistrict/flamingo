import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { doNames } from "@flamingo/protocol";
import { validateOAuthRedirectUri } from "@/dos/org-oauth/clients.ts";
import { getPublicSignInInfo, type PublicSignInInfo } from "@/sign-in/index.ts";
import { approvalPageHeaders } from "./approval-page.server.ts";
import { serverFnEnv } from "./env.server.ts";
import { readServerFnSession } from "./session.server.ts";

export interface OAuthAuthorizeSessionUser {
  userId: string;
  orgId: string;
  bouncerSub: string;
  name: string | null;
  username: string | null;
  impersonating: boolean;
}

export interface OAuthAuthorizePageState {
  orgId: string;
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  redirectOrigin: string | null;
  redirectValid: boolean;
  state: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  loginUrl: string;
  signIn: PublicSignInInfo;
  session: OAuthAuthorizeSessionUser | null;
}

function parseDisplayRedirect(raw: string): { redirectOrigin: string | null; redirectValid: boolean } {
  if (!raw) return { redirectOrigin: null, redirectValid: false };
  try {
    const parsed = validateOAuthRedirectUri(raw);
    return { redirectOrigin: parsed.origin, redirectValid: true };
  } catch {
    return { redirectOrigin: null, redirectValid: false };
  }
}

export const getOAuthAuthorizeState = createServerFn({ method: "GET" }).handler(
  async (): Promise<OAuthAuthorizePageState> => {
    const env = serverFnEnv();
    const request = getRequest();
    const url = new URL(request.url);
    const params = url.searchParams;

    approvalPageHeaders();

    const session = await readServerFnSession(request, env, true);
    const orgId = params.get("org_id") ?? session?.orgId ?? "";
    const clientId = params.get("client_id") ?? "";
    const redirectUri = params.get("redirect_uri") ?? "";

    let clientName: string | null = null;
    if (orgId && clientId) {
      try {
        const info = await env.ORG_DO.getByName(doNames.org(orgId)).getOAuthClientPublicInfo(clientId);
        clientName = info?.clientName ?? null;
      } catch {
        clientName = null;
      }
    }

    const { redirectOrigin, redirectValid } = parseDisplayRedirect(redirectUri);

    return {
      orgId,
      clientId,
      clientName,
      redirectUri,
      redirectOrigin,
      redirectValid,
      state: params.get("state") ?? "",
      scope: params.get("scope") ?? "org:read data:read data:write",
      codeChallenge: params.get("code_challenge") ?? "",
      codeChallengeMethod: params.get("code_challenge_method") ?? "S256",
      loginUrl: `/auth/login?return_to=${encodeURIComponent(url.pathname + url.search)}`,
      signIn: getPublicSignInInfo(env),
      session: session
        ? {
            userId: session.userId,
            orgId: session.orgId,
            bouncerSub: session.bouncerSub,
            name: session.name,
            username: session.username,
            impersonating: Boolean(session.impersonating),
          }
        : null,
    };
  },
);
