import { doNames, FlamingoError, toFlamingoError } from "@flamingo/protocol";
import { sha256Hex, toBase64Url } from "@flamingo/core";
import { denied } from "../../dos/connections.ts";
import { accountOwner, providerFor, sharedApi } from "../../dos/shared-api.ts";
import type { Env } from "../../env.ts";
import { htmlPage } from "../../html-page.ts";
import { clearCookieHeader, parseCookies } from "../../http.ts";
import { requestTokens, usesPkce } from "../../oauth-tokens.ts";
import { sealJson, unsealJson } from "../../sealed.ts";
import { memberLabel } from "../connections.ts";
import { escapeHtml } from "../pages.ts";
import { resolveSiteViewer } from "../viewer.ts";
import {
  callbackPage,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_MS,
  providerIdentity,
  renderAuthorizeRedirectPage,
  renderConsentPage,
} from "./oauth-pages.ts";
import {
  API_OAUTH_CALLBACK_PATH,
  assertConnectScope,
  databaseStub,
  type ApiScope,
  type OAuthState,
} from "./shared.ts";

export async function startConnect(
  request: Request,
  env: Env,
  url: URL,
  scope: ApiScope,
  apiId: string,
): Promise<Response> {
  const { auth, session } = await resolveSiteViewer(env, request, scope);
  assertConnectScope(auth);
  const db = databaseStub(env, scope);
  const consumer = await db.viewerConnection(auth, apiId);
  let approval: string | undefined;
  let start;
  if (consumer) {
    if (!session) denied("Connect from a signed-in browser.");
    const api = await sharedApi(env, { ...auth, personalSession: true }, consumer);
    start = api.start();
    const member = accountOwner(env, auth);
    const status = await member.accountStatus(api.account);
    if (request.method === "GET") {
      const nonce = await member.beginApproval(api.account);
      const ticket = await sealJson(env, "api-consent", { nonce, uid: auth.uid, binding: api.binding });
      const meta = await env.ORG_DO.getByName(doNames.org(scope.orgId)).getDatabaseMeta(scope.databaseId);
      if (api.registration.kind !== "oauth2") denied();
      const preset = providerFor(api.registration);
      const provider = escapeHtml(preset?.name ?? api.registration.host);
      const maintainers = await Promise.all(api.maintainers.map((id) => memberLabel(env, id)));
      const label = status.label ? escapeHtml(status.label) : "your " + provider + " account";
      const siteName = escapeHtml(meta?.name ?? "this site");
      return renderConsentPage({
        siteName,
        label,
        consumer,
        provider,
        maintainers,
        isGoogleWorkspace: preset?.id === "google-workspace",
        ticket,
      });
    }
    if (request.headers.get("Origin") !== url.origin) denied();
    const form = await request.formData();
    const ticket = await unsealJson<{ nonce: string; uid: string; binding: string }>(
      env,
      "api-consent",
      String(form.get("ticket")),
    );
    if (!ticket || ticket.uid !== auth.uid || ticket.binding !== api.binding) denied("Start the sign-in again.");
    const decision = form.get("decision");
    if (decision === "cancel") {
      await member.cancelApproval(ticket.nonce);
      return htmlPage({ title: "Cancelled", body: "<p>Access declined. You can close this window.</p>" });
    }
    if (decision !== "authorize") denied("Authorize this account with the provider first.");
    approval = ticket.nonce;
  } else {
    if (request.method !== "GET") denied();
    start = await db.apiOAuthStart(auth, apiId);
  }
  const verifier = usesPkce(start) ? toBase64Url(crypto.getRandomValues(new Uint8Array(32))) : "";
  const state = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const authorize = new URL(start.authorizeUrl);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", start.clientId);
  authorize.searchParams.set("redirect_uri", `${url.origin}${API_OAUTH_CALLBACK_PATH}`);
  authorize.searchParams.set("state", state);
  if (verifier) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    authorize.searchParams.set("code_challenge", toBase64Url(new Uint8Array(digest)));
    authorize.searchParams.set("code_challenge_method", "S256");
  }
  if (start.scopes.length > 0) authorize.searchParams.set(start.scopeParam, start.scopes.join(start.scopeSeparator));
  for (const [name, value] of Object.entries(start.authorizeParams)) {
    if (name !== "code_challenge" && name !== "code_challenge_method") authorize.searchParams.set(name, value);
  }

  const sealed = await sealJson(env, "api-oauth-state", {
    ...scope,
    apiId,
    principal: start.principal,
    ...(approval ? { approval } : {}),
    binding: await sha256Hex(start.binding),
    verifier,
    state,
    exp: Date.now() + OAUTH_STATE_TTL_MS,
  } satisfies OAuthState);
  return renderAuthorizeRedirectPage(
    authorize,
    sealed,
    approval ? OAUTH_STATE_COOKIE + "_" + state : OAUTH_STATE_COOKIE,
    url.protocol === "https:",
  );
}

export async function finishConnect(request: Request, env: Env, url: URL): Promise<Response> {
  const cookies = parseCookies(request);
  const state = url.searchParams.get("state") ?? "";
  const scoped = OAUTH_STATE_COOKIE + "_" + state;
  const cookie = /^[a-zA-Z0-9_-]{22}$/.test(state) && cookies[scoped] ? scoped : OAUTH_STATE_COOKIE;
  const clearState = clearCookieHeader(cookie, url.protocol === "https:", API_OAUTH_CALLBACK_PATH);
  try {
    const raw = cookies[cookie];
    const saved = raw ? await unsealJson<OAuthState>(env, "api-oauth-state", raw) : null;
    if (!saved || saved.state !== url.searchParams.get("state") || saved.exp <= Date.now()) {
      throw new FlamingoError("UNAUTHENTICATED", "This sign-in expired or was started in another browser. Start it again.");
    }
    if (url.searchParams.has("error")) {
      throw new FlamingoError("UNAUTHENTICATED", "The provider did not connect the account.");
    }
    const code = url.searchParams.get("code");
    if (!code) throw new FlamingoError("INVALID_QUERY", "The provider returned no authorization code.");

    const scope = { orgId: saved.orgId, databaseId: saved.databaseId };
    const { auth, session } = await resolveSiteViewer(env, request, scope);
    assertConnectScope(auth);
    const db = databaseStub(env, scope);
    const currentApi = async () => {
      if (!session || !saved || saved.principal !== auth.uid) denied();
      const consumer = await db.viewerConnection(auth, saved.apiId);
      if (!consumer) denied();
      const api = await sharedApi(env, { ...auth, personalSession: true }, consumer);
      if ((await sha256Hex(api.binding)) !== saved.binding) denied("This approval is stale. Start again.");
      return api;
    };
    const shared = saved.approval ? await currentApi() : null;
    if (shared && saved.approval) await accountOwner(env, auth).checkApproval(shared.account, saved.approval);
    const client = shared ? await shared.client() : await db.apiOAuthClient(auth, saved.apiId, saved.principal);
    if ((await sha256Hex(client.binding)) !== saved.binding) {
      throw new FlamingoError("UNAUTHENTICATED", "This API changed while you were signing in. Connect it again.");
    }
    const { tokens, response } = await requestTokens(
      client,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: `${url.origin}${API_OAUTH_CALLBACK_PATH}`,
        ...(saved.verifier && { code_verifier: saved.verifier }),
      },
      shared?.start().scopes,
    );
    if (shared && saved.approval) {
      const identity = await providerIdentity(shared.registration, tokens.accessToken, response);
      await currentApi();
      await accountOwner(env, auth).approveAccount(shared.account, saved.approval, { identity, tokens });
    } else {
      await db.storeApiConnection(auth, saved.apiId, saved.principal, tokens, client.binding);
    }
    return callbackPage(
      200,
      "Connected",
      `Your account is connected. You can close this window.`,
      saved.apiId,
      clearState,
      shared ? scope.databaseId : undefined,
    );
  } catch (err) {
    const flg = toFlamingoError(err);
    return callbackPage(flg.status, "Not connected", `${flg.message} ${flg.hint}`, null, clearState);
  }
}
