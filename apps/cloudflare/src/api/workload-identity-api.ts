import { FlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import {
  getWorkloadJwks,
  getWorkloadOpenIdConfiguration,
  OPENID_CONFIGURATION_PATH,
  WORKLOAD_JWKS_PATH,
} from "../workload-identity.ts";

const WELL_KNOWN_CACHE_CONTROL = "public, max-age=300";

function jsonWellKnownResponse(
  request: Request,
  body: unknown,
  init: { status?: number; cacheControl?: string } = {},
): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
  };
  if (init.cacheControl) {
    headers["Cache-Control"] = init.cacheControl;
  }
  return new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
    status: init.status ?? 200,
    headers,
  });
}

/**
 * Serve unauthenticated public OIDC workload identity discovery routes:
 * - `GET` / `HEAD` `/.well-known/openid-configuration`
 * - `GET` / `HEAD` `/.well-known/jwks.json`
 *
 * Returns `null` for every other path or HTTP method so `/.well-known/bouncer.json` and
 * `/.well-known/oauth-authorization-server` are completely unaffected.
 */
export async function handleWorkloadIdentityRequest(
  request: Request,
  env: Env,
  url: URL = new URL(request.url),
): Promise<Response | null> {
  if (url.pathname !== OPENID_CONFIGURATION_PATH && url.pathname !== WORKLOAD_JWKS_PATH) {
    return null;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return null;
  }

  if (!env.WORKLOAD_IDENTITY_KEY?.trim()) {
    const err = new FlamingoError(
      "NOT_FOUND",
      "This deployment does not issue workload identity tokens.",
      {
        hint: "Set the WORKLOAD_IDENTITY_KEY Worker secret (an RS256 PKCS#8 PEM private key) to publish OIDC workload identity metadata.",
      },
    );
    return jsonWellKnownResponse(request, err.toEnvelope(), { status: 404 });
  }

  if (url.pathname === OPENID_CONFIGURATION_PATH) {
    return jsonWellKnownResponse(request, getWorkloadOpenIdConfiguration(env, url.origin), {
      cacheControl: WELL_KNOWN_CACHE_CONTROL,
    });
  }

  return jsonWellKnownResponse(request, await getWorkloadJwks(env), {
    cacheControl: WELL_KNOWN_CACHE_CONTROL,
  });
}
