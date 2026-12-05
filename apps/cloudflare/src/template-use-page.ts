import { FlamingoError, toFlamingoError } from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { resolveAuthFromBouncerSession } from "./auth.ts";
import { readBouncerSession } from "./bouncer.ts";
import { isSameOriginRequest } from "./http.ts";
import { htmlPage } from "./html-page.ts";
import { escapeHtml } from "./sites/pages.ts";
import { createDatabase, getVisibleTemplate } from "./templates.ts";

/**
 * `/templates/<template>/use`: one-click "Use this template" links (e.g. from the docs).
 * Signed-out visitors sign in first. A click from one of Flamingo's own pages creates the copy and
 * opens it in the Database Inspector; any other arrival (another site, the sign-in redirect, a
 * pasted link) gets a confirmation page first, so a link elsewhere can't spend an organization's
 * resources without the user choosing to.
 */
const TEMPLATE_USE_RE = /^\/templates\/([^/]+)\/use$/;

export async function handleTemplateUsePage(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = TEMPLATE_USE_RE.exec(url.pathname);
  if (!match || (request.method !== "GET" && request.method !== "POST")) return null;
  const ref = decodeURIComponent(match[1]!);

  const bouncerSess = await readBouncerSession(request, env);
  if (!bouncerSess) {
    const loginUrl = new URL("/auth/login", url.origin);
    loginUrl.searchParams.set("return_to", url.pathname);
    return Response.redirect(loginUrl.toString(), 302);
  }
  try {
    const caller = await resolveAuthFromBouncerSession(env, bouncerSess.session);
    const fromFlamingo =
      request.method === "GET"
        ? request.headers.get("Sec-Fetch-Site") === "same-origin"
        : isSameOriginRequest(request, url);
    if (request.method === "POST" && !fromFlamingo) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Confirm the copy from its Flamingo page.");
    }
    if (!fromFlamingo) {
      const template = await getVisibleTemplate(env, caller, ref);
      const org = bouncerSess.session.orgName ? ` <strong>${escapeHtml(bouncerSess.session.orgName)}</strong>` : "";
      return htmlPage({
        title: "Use template",
        body: `<h1>Copy “${escapeHtml(template.title)}”?</h1>
${template.description ? `<p>${escapeHtml(template.description)}</p>` : ""}
<p>This creates a new database in your organization${org} with the template's Security Rules, documents and files. You'll be its owner.</p>
<form method="post"><button type="submit">Create my copy</button> <a href="/">Cancel</a></form>`,
      });
    }
    const created = await createDatabase(env, caller, { template: ref });
    return Response.redirect(new URL(`/databases/${encodeURIComponent(created.id)}`, url.origin).toString(), 303);
  } catch (err) {
    const flg = toFlamingoError(err);
    return htmlPage({
      title: "Use template",
      status: flg.status,
      body: `<h1>Could not use this template</h1><p>${escapeHtml(flg.message)}</p><p>${escapeHtml(flg.hint)}</p>`,
    });
  }
}
