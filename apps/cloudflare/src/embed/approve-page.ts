import { toFlamingoError, type AuthContext } from "@flamingo/protocol";
import { resolveAuthFromBouncerSession } from "../auth.ts";
import {
  BouncerSessionError,
  deriveOrgId,
  getBouncerIssuerUrl,
  listBouncerOrgs,
  readBouncerSession,
  resolveAppOrigin,
  type FlamingoSession,
} from "../bouncer.ts";
import type { Env } from "../env.ts";
import { htmlPage } from "../html-page.ts";
import { isPositivelySameOrigin } from "../http.ts";
import { escapeHtml } from "../sites/pages/shared.ts";
import { answerEmbedSignIn, EMBED_APPROVE_PATH, readEmbedSignInRequest, type EmbedSignInRequest } from "./sign-in.ts";

/**
 * `/embed/approve`: where a viewer allows an app to show their Flamingo pages, always as a page of
 * its own (never framed). Script-free; the answer is a same-origin form post.
 */
export async function handleEmbedApprovePage(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== EMBED_APPROVE_PATH || (request.method !== "GET" && request.method !== "POST")) return null;
  const signIn = await readEmbedSignInRequest(env, url.searchParams.get("request"));
  if (!signIn) {
    return page("This request has expired", "<p>Go back to the app and choose <b>Sign in to Flamingo</b> again.</p>", 410);
  }
  let setCookie: string[] = [];
  let response: Response;
  try {
    const browser = await readBouncerSession(request, env, { refresh: true });
    setCookie = browser.setCookie;
    response = await respond(request, env, url, signIn, browser.session);
  } catch (err) {
    if (err instanceof BouncerSessionError) setCookie = err.setCookie;
    const { message, hint, status } = toFlamingoError(err instanceof BouncerSessionError ? err.cause : err);
    response = page("Something went wrong", `<p>${escapeHtml(message)}</p><p>${escapeHtml(hint)}</p>`, status);
  }
  const headers = new Headers(response.headers);
  for (const cookie of setCookie) headers.append("Set-Cookie", cookie);
  return new Response(response.body, { status: response.status, headers });
}

async function respond(
  request: Request,
  env: Env,
  url: URL,
  signIn: EmbedSignInRequest,
  session: FlamingoSession | null,
): Promise<Response> {
  const here = `${url.pathname}?${new URLSearchParams({ request: url.searchParams.get("request")! })}`;
  if (!session) return signInPage(request, url, here);
  if (session.impersonating) {
    return page(
      "Not available while impersonating",
      "<p>Stop impersonating to let an app show Flamingo pages signed in as you.</p>",
      403,
    );
  }
  if (session.orgId !== signIn.orgId) return wrongOrganizationPage(request, env, signIn, session, here);

  const auth = await resolveAuthFromBouncerSession(env, session, { orgId: signIn.orgId });
  if (request.method === "GET") return approvalPage(signIn, session, auth, here);
  if (!isPositivelySameOrigin(request, url)) {
    return page("Not accepted", "<p>Answer on Flamingo's own page.</p>", 403);
  }
  const allowed = (await request.formData()).get("decision") === "allow";
  await answerEmbedSignIn(env, signIn, allowed ? { status: "approved", auth } : { status: "denied" });
  return allowed
    ? page("You're signed in", "<p>Go back to the app: the page opens there by itself. You can close this window.</p>")
    : page("Not allowed", "<p>The app was not given access. You can close this window.</p>");
}

function signInPage(request: Request, url: URL, here: string): Response {
  const login = `/auth/login?${new URLSearchParams({ return_to: here })}`;
  // After a failed sign-in, wait for the viewer: going straight back would loop.
  if (request.method === "GET" && !url.searchParams.has("bouncer_error")) {
    return new Response(null, { status: 302, headers: { Location: login, "Cache-Control": "no-store" } });
  }
  return page("Sign in to Flamingo", `<p>You need to sign in to continue.</p><p><a href="${escapeHtml(login)}">Sign in</a></p>`);
}

function approvalPage(signIn: EmbedSignInRequest, session: FlamingoSession, auth: AuthContext, here: string): Response {
  const organization = escapeHtml(session.orgName ?? "your personal workspace");
  const viewer = escapeHtml(session.name ?? session.username ?? auth.uid ?? "you");
  return page(
    "Show Flamingo pages in this app?",
    `<p><code>${escapeHtml(signIn.origin)}</code> wants to show Flamingo pages from <b>${organization}</b>, signed in as <b>${viewer}</b>.</p>
<p>The app should be showing this code right now:</p>
<p class="code">${escapeHtml(signIn.code)}</p>
<p>If you don't see it there, or you didn't open a page in this app, choose Cancel.</p>
<p>Pages in the app can read and change what you can. The app itself never gets your sign-in. You can end this in Settings → Connections.</p>
<form method="post" action="${escapeHtml(here)}">
<button name="decision" value="allow">Allow</button>
<button name="decision" value="cancel" class="secondary">Cancel</button>
</form>`,
  );
}

/** Signed in, but working in another organization: they may belong to this one too. */
async function wrongOrganizationPage(
  request: Request,
  env: Env,
  signIn: EmbedSignInRequest,
  session: FlamingoSession,
  here: string,
): Promise<Response> {
  const issuer = getBouncerIssuerUrl(env);
  const { orgs } = session.temporary
    ? { orgs: [] }
    : await listBouncerOrgs(env, resolveAppOrigin(env, request), session);
  const ids = await Promise.all(orgs.map((org) => deriveOrgId(issuer, `org|${org.id}`)));
  const organization = orgs[ids.indexOf(signIn.orgId)];
  if (organization) {
    return page(
      "Switch organization",
      `<p>This page belongs to <b>${escapeHtml(organization.name)}</b>. You are working in <b>${escapeHtml(session.orgName ?? "your personal workspace")}</b>.</p>
<form method="post" action="/auth/switch-org">
<input type="hidden" name="organization_id" value="${escapeHtml(organization.id)}">
<input type="hidden" name="return_to" value="${escapeHtml(here)}">
<button>Switch to ${escapeHtml(organization.name)}</button>
</form>`,
    );
  }
  await answerEmbedSignIn(env, signIn, { status: "no-access" });
  const login = `/auth/login?${new URLSearchParams({ return_to: here })}`;
  return page(
    "You don't have access to this page",
    `<p>It belongs to an organization that <b>${escapeHtml(session.name ?? session.username ?? "this account")}</b> is not a member of.</p>
<p>Ask someone there to invite you, or <a href="${escapeHtml(login)}">sign in with another account</a>.</p>`,
    403,
  );
}

function page(title: string, body: string, status = 200): Response {
  return htmlPage({ title, status, body: `<h1>${escapeHtml(title)}</h1>${body}` });
}
