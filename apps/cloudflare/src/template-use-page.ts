import { FlamingoError, toFlamingoError } from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { resolveAuthFromBouncerSession } from "./auth.ts";
import { readBouncerSession } from "./bouncer.ts";
import { isPositivelySameOrigin } from "./http.ts";
import { htmlPage } from "./html-page.ts";
import { escapeHtml } from "./sites/pages.ts";
import { createDatabase, getVisibleTemplate } from "./templates.ts";

/**
 * `/templates/<template>/use`: "Use this template" links (e.g. from the docs). Signed-out visitors
 * sign in first. GET only shows what the copy will be, with a "Create my copy" button (so links,
 * previews and prefetches never spend an organization's resources); the button's same-origin POST
 * creates the copy and opens it in the Database Inspector.
 */
const TEMPLATE_USE_RE = /^\/templates\/([^/]+)\/use$/;

export async function handleTemplateUsePage(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = TEMPLATE_USE_RE.exec(url.pathname);
  if (!match || (request.method !== "GET" && request.method !== "POST")) return null;
  const ref = decodeURIComponent(match[1]!);

  // A navigation (the link, or the confirm form's POST): its response carries a refreshed cookie.
  const { session, setCookie } = await readBouncerSession(request, env, { refresh: true });
  const withSessionCookie = (response: Response) => {
    const out = new Response(response.body, response);
    for (const cookie of setCookie) out.headers.append("Set-Cookie", cookie);
    return out;
  };
  if (!session) {
    const loginUrl = new URL("/auth/login", url.origin);
    loginUrl.searchParams.set("return_to", url.pathname);
    return withSessionCookie(Response.redirect(loginUrl.toString(), 302));
  }
  try {
    const caller = await resolveAuthFromBouncerSession(env, session);
    if (request.method === "GET") {
      const template = await getVisibleTemplate(env, caller, ref);
      const org = session.orgName ? ` <strong>${escapeHtml(session.orgName)}</strong>` : "";
      return withSessionCookie(
        htmlPage({
          title: "Use template",
          body: `<h1>Copy “${escapeHtml(template.title)}”?</h1>
${template.description ? `<p>${escapeHtml(template.description)}</p>` : ""}
<p>This creates a new database in your organization${org} with the template's Security Rules, documents and files. You'll be its owner.</p>
<form method="post"><button type="submit">Create my copy</button> <a href="/">Cancel</a></form>`,
        }),
      );
    }
    if (!isPositivelySameOrigin(request, url)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Confirm the copy from its Flamingo page.");
    }
    const created = await createDatabase(env, caller, { template: ref });
    return withSessionCookie(
      Response.redirect(new URL(`/databases/${encodeURIComponent(created.id)}`, url.origin).toString(), 303),
    );
  } catch (err) {
    const flg = toFlamingoError(err);
    return withSessionCookie(
      htmlPage({
        title: "Use template",
        status: flg.status,
        body: `<h1>Could not use this template</h1><p>${escapeHtml(flg.message)}</p><p>${escapeHtml(flg.hint)}</p>`,
      }),
    );
  }
}
