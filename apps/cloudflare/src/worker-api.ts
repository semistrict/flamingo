import { newWorkersRpcResponse } from "capnweb";
import { RPC_SESSION_OPTIONS } from "./rpc-errors.ts";
import { assertSupportedCli, CLI_VERSION_HEADER, FlamingoError } from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { isSameOriginRequest, jsonError } from "./http.ts";
import { checkWorkerDeploymentSecrets } from "./lib/startup-secrets.ts";
import { handleSignInRequest } from "./sign-in/index.ts";
import { FlamingoRpcRoot } from "./rpc-gateway.ts";
import { handleMcpRequest } from "./mcp-handler.ts";
import { handleCommandApiRequest } from "./command-api.ts";
import { handleApiRequest } from "./sites/apis.ts";
import { handleBundleRequest } from "./sites/bundles.ts";
import { handleFontsRequest } from "./sites/fonts.ts";
import { handleNpmRequest } from "./sites/npm.ts";
import { handleSitePageRequest } from "./sites/pages.ts";
import { handleReactRuntimeRequest } from "./sites/react-runtime.ts";
import { handleSecretRequestPage } from "./sites/secret-requests.ts";
import { sitePreviewCookieFrom } from "./sites/preview-token.ts";

import { apiSession } from "./api/shared.ts";
import { handleWorkloadIdentityRequest } from "./api/workload-identity-api.ts";
import { handleAuthRequest } from "./api/auth-api.ts";
import { handleSuperadminRequest, handleBootstrapRequest } from "./api/superadmin-api.ts";
import { handleConsoleDatabasesRequest, handleConsoleLogsAndFoldersRequest } from "./api/console-databases-api.ts";
import { handleConsoleCommentsRequest } from "./api/console-comments-api.ts";
import { handleConsoleTeamsRequest } from "./api/console-teams-api.ts";
import { handleConsoleInboxRequest } from "./api/console-inbox-api.ts";
import { handleConsoleOrgWatchApi } from "./api/console-org-watch-api.ts";
import { handleConsoleIdentityRequest } from "./api/console-identity-api.ts";
import { handleConsolePersonalConnectionsRequest } from "./api/console-personal-connections-api.ts";
import { handleOAuthRequest } from "./api/oauth-api.ts";
import { handleDocsRequest } from "./api/docs-api.ts";
import { handleAssetsRequest } from "./api/assets-api.ts";
import { handleGitRequest } from "./api/git-api.ts";
import { handleSiteBuildsRequest } from "./api/site-builds-api.ts";
import { handleRealtimeRequest } from "./api/realtime-api.ts";
import { handleEmbedRequest } from "./api/embed-api.ts";
import { handleWebhookRequest } from "./api/webhooks-api.ts";

/**
 * Handles all native Flamingo backend/protocol/site/auth/MCP/RPC routes directly
 * at the Worker edge without React SSR overhead.
 * Returns `null` for browser UI routes (e.g. `GET /`, `GET /oauth/authorize`,
 * TanStack Start `/_serverFn/*`, and static assets) so `src/server.ts` delegates them
 * to TanStack Start.
 */
export async function handleWorkerApiRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  try {
    const secretError = checkWorkerDeploymentSecrets(env);
    if (secretError) return jsonError(secretError);

    assertSupportedCli(request.headers.get(CLI_VERSION_HEADER));

    const url = new URL(request.url);

    if (env.EMULATOR?.handleRequest) {
      const emulatorResponse = await env.EMULATOR.handleRequest(request, url);
      if (emulatorResponse) return emulatorResponse;
    }

    const accountResponse =
      (await handleSignInRequest(request, env)) ??
      (await handleWorkloadIdentityRequest(request, env, url)) ??
      (await handleAuthRequest(request, env, url)) ??
      (await handleSuperadminRequest(request, env, url));
    if (accountResponse) return accountResponse;

    if (url.pathname.startsWith("/api/console/")) {
      if (request.method !== "GET" && !isSameOriginRequest(request, url)) {
        throw new FlamingoError("FORBIDDEN_SCOPE", "Console actions are only accepted from Flamingo's own pages.");
      }
      const consoleResponse =
        (await handleConsoleDatabasesRequest(request, env, url)) ??
        (await handleConsoleCommentsRequest(request, env, url)) ??
        (await handleConsoleTeamsRequest(request, env, url)) ??
        (await handleConsoleInboxRequest(request, env, url)) ??
        (await handleConsoleOrgWatchApi(request, env, url)) ??
        (await handleConsolePersonalConnectionsRequest(request, env, url)) ??
        (await handleConsoleLogsAndFoldersRequest(request, env, url)) ??
        (await handleConsoleIdentityRequest(request, env, url));
      if (consoleResponse) return consoleResponse;
    }

    const bootstrap = await handleBootstrapRequest(request, env, url);
    if (bootstrap) return bootstrap;

    if (url.pathname === "/rpc") {
      // Browsers let any site open WebSockets: only same-origin pages may use the session cookie.
      // A WebSocket upgrade cannot set cookies, so the session is read without refreshing.
      const sameOrigin = isSameOriginRequest(request, url);
      const session = sameOrigin ? await apiSession(request, env) : null;
      const previewCookie = sameOrigin ? sitePreviewCookieFrom(request) : null;
      const rpcRoot = new FlamingoRpcRoot(env, url.origin, session, previewCookie);
      if (env.EMULATOR?.handleRpc) {
        return await env.EMULATOR.handleRpc(request, rpcRoot, RPC_SESSION_OPTIONS);
      }
      return await newWorkersRpcResponse(request, rpcRoot, RPC_SESSION_OPTIONS);
    }

    const oauth = await handleOAuthRequest(request, env, url);
    if (oauth) return oauth;
    if (url.pathname === "/mcp") return await handleMcpRequest(request, env, ctx);

    const response =
      (await handleCommandApiRequest(request, env, url)) ??
      (await handleDocsRequest(request, env, url)) ??
      handleBundleRequest(request, url) ??
      handleReactRuntimeRequest(url) ??
      (await handleNpmRequest(request, url)) ??
      (await handleFontsRequest(request, url)) ??
      (await handleSitePageRequest(request, env, url, ctx)) ??
      (await handleEmbedRequest(request, env, url)) ??
      (await handleApiRequest(request, env, url)) ??
      (await handleWebhookRequest(request, env, url)) ??
      (await handleSecretRequestPage(request, env, url)) ??
      (await handleAssetsRequest(request, env, url, ctx)) ??
      (await handleGitRequest(request, env, url)) ??
      (await handleSiteBuildsRequest(request, env, url)) ??
      (await handleRealtimeRequest(request, env, url));
    if (response) return response;

    // Return canonical JSON 404 for unknown API/v1 routes; let UI routes & /_serverFn/* fall through to TanStack Start
    if (
      url.pathname.startsWith("/api/") ||
      url.pathname.startsWith("/v1/") ||
      url.pathname.startsWith("/_admin/")
    ) {
      return Response.json(
        new FlamingoError("NOT_FOUND", `Route '${request.method} ${url.pathname}' not found.`, {
          hint: "Read GET /llms.txt for Flamingo endpoints (/auth/temporary, /v1/commands, /rpc, /mcp, /v1/orgs/:org/sites/:site/*, /sites/:org/:site/*).",
        }).toEnvelope(),
        { status: 404 },
      );
    }

    return null;
  } catch (err) {
    return jsonError(err);
  }
}
