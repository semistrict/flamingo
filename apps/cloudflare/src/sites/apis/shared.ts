import { doNames, FlamingoError, hasScope, type AuthContext } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import { bearerTokenFrom } from "../../http.ts";
import { SITE_REQUEST_HEADER } from "../shell-config.ts";
import { resolveSiteViewer } from "../viewer.ts";

export interface ApiScope {
  orgId: string;
  databaseId: string;
}

export interface OAuthState {
  orgId: string;
  databaseId: string;
  apiId: string;
  principal: string;
  /** SHA-256 of the API's credential binding when the sign-in started (see `apiBinding`). */
  binding: string;
  verifier: string;
  state: string;
  exp: number;
  approval?: string;
}

export const API_OAUTH_CALLBACK_PATH = "/oauth/apis/callback";
/** Maximum request body buffered by `/apis/proxy/*` (keeps peak Worker memory well below 128 MiB). */
export const MAX_API_PROXY_BODY_BYTES = 10 * 1024 * 1024;

export function databaseStub(env: Env, scope: ApiScope) {
  return env.DATABASE_DO.getByName(doNames.database(scope.orgId, scope.databaseId));
}

/** The caller of a fetch-style API request (not a navigation), holding `requiredScope`. */
export async function apiCaller(
  request: Request,
  env: Env,
  scope: ApiScope,
  requiredScope: "data:read" | "data:write",
): Promise<AuthContext> {
  const hasBearer = Boolean(bearerTokenFrom(request));
  if (!hasBearer && !request.headers.has(SITE_REQUEST_HEADER)) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Browser calls to this API must come from a hosted site (send the ${SITE_REQUEST_HEADER} header), or use a bearer token.`,
    );
  }
  const { auth, session } = await resolveSiteViewer(env, request, scope);
  if (!hasScope(auth, requiredScope)) {
    throw new FlamingoError("FORBIDDEN_SCOPE", `This token lacks the '${requiredScope}' scope.`, {
      details: { requiredScope },
    });
  }
  // An embedded page's viewer signed in themselves, like one with a browser session.
  const signedIn = Boolean(session || auth.embedGrantId);
  return { ...auth, personalSession: signedIn && !request.headers.has("X-Flamingo-Shared-View") };
}

/** Connecting an account stores credentials others may use: it needs `data:write`. */
export function assertConnectScope(auth: AuthContext): void {
  if (!hasScope(auth, "data:write")) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "This token lacks the 'data:write' scope.", {
      details: { requiredScope: "data:write" },
    });
  }
}
