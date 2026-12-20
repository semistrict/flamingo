import {
  doNames,
  FlamingoError,
  renderShellThemeHeadMarkup,
  toFlamingoError,
  type OrgThemeRecord,
} from "@flamingo/protocol";
import type { Env } from "./env.ts";
import { resolveAuthFromBouncerSession } from "./auth.ts";
import { BouncerSessionError, readBouncerSession } from "./bouncer.ts";
import { isPositivelySameOrigin } from "./http.ts";
import { escapeHtml } from "./sites/pages.ts";
import { findBuiltinStarter, type BuiltinStarter } from "./starters.ts";
import { createDatabase, getVisibleTemplate } from "./templates.ts";

/**
 * `/templates/<template>/use`: "Use this template" links (e.g. from docs or starter links).
 * Signed-out visitors sign in first. GET only shows a theme-integrated confirmation card with a
 * "Create my copy" button (so links, previews, and prefetches never spend org resources); the
 * button's same-origin POST creates the database and redirects to the Database Inspector.
 */
const TEMPLATE_USE_RE = /^\/templates\/([^/]+)\/use$/;

const CATEGORY_LABELS: Record<BuiltinStarter["category"], string> = {
  team: "Team App",
  ops: "Cloud Ops",
  data: "Data & Docs",
  agents: "Agents",
};

function renderThemedUsePage(input: {
  title: string;
  status?: number;
  orgTheme: OrgThemeRecord | null;
  body: string;
}): Response {
  const themeHead = renderShellThemeHeadMarkup(input.orgTheme, "inherit");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <link rel="icon" href="/favicon-192x192.png?v=2" sizes="192x192" type="image/png">
  <link rel="icon" href="/favicon-32x32.png?v=2" sizes="32x32" type="image/png">
  <link rel="icon" href="/favicon.ico?v=2" sizes="any">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png?v=2">
  <title>${escapeHtml(input.title)} — Flamingo</title>
  ${themeHead}
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html { min-height: 100%; background: var(--background); color: var(--foreground); font-family: var(--font-sans, system-ui, -apple-system, sans-serif); }
    body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 24px 16px; background: transparent; color: var(--foreground); line-height: 1.5; }
    .shell { width: 100%; max-width: 34rem; display: flex; flex-direction: column; gap: 16px; }
    .brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; font-size: 0.95rem; letter-spacing: -0.02em; color: var(--foreground); text-decoration: none; }
    .brand:hover { color: var(--primary); }
    .card { background: var(--card); color: var(--card-foreground); border: 1px solid var(--border); border-radius: calc(var(--radius, 10px) + 4px); overflow: hidden; box-shadow: 0 12px 32px -12px rgba(0, 0, 0, 0.25); }
    .card-head { padding: 22px 24px 16px; border-bottom: 1px solid var(--border); }
    .card-body { padding: 20px 24px 24px; display: flex; flex-direction: column; gap: 16px; }
    .badges { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
    .badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 10px; border-radius: 999px; font-size: 0.72rem; font-weight: 600; border: 1px solid var(--border); background: var(--secondary); color: var(--secondary-foreground); }
    .badge-primary { border-color: color-mix(in srgb, var(--primary) 40%, transparent); background: color-mix(in srgb, var(--primary) 14%, transparent); color: var(--primary); }
    .badge-warn { border-color: color-mix(in srgb, var(--warning, #d97706) 40%, transparent); background: var(--warning-surface, var(--muted)); color: var(--warning-foreground, var(--foreground)); }
    h1 { margin: 0; font-size: 1.35rem; font-weight: 650; letter-spacing: -0.02em; line-height: 1.25; }
    p { margin: 0; font-size: 0.9rem; color: var(--muted-foreground); }
    .desc { margin-top: 6px; color: var(--muted-foreground); }
    .highlights { margin: 0; padding: 0; list-style: none; display: grid; gap: 6px; }
    .highlights li { display: flex; align-items: center; gap: 8px; font-size: 0.84rem; color: var(--foreground); }
    .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--primary); flex-shrink: 0; }
    .meta-strip { display: flex; flex-wrap: wrap; gap: 8px; padding: 12px 14px; border-radius: var(--radius, 8px); background: var(--muted); font-size: 0.8rem; color: var(--muted-foreground); }
    .meta-strip strong { color: var(--foreground); font-weight: 600; }
    label { display: flex; flex-direction: column; gap: 6px; }
    .field-label { font-size: 0.78rem; font-weight: 600; color: var(--muted-foreground); }
    input[type="text"] { width: 100%; padding: 9px 12px; font: inherit; font-size: 0.92rem; border-radius: var(--radius, 8px); border: 1px solid var(--input, var(--border)); background: var(--background); color: var(--foreground); outline: none; }
    input[type="text"]:focus { border-color: var(--primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--ring, var(--primary)) 35%, transparent); }
    .actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding-top: 4px; }
    .actions-left { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 9px 16px; border-radius: var(--radius, 8px); font: inherit; font-size: 0.88rem; font-weight: 600; text-decoration: none; cursor: pointer; border: 1px solid transparent; transition: opacity 120ms ease, background 120ms ease; }
    .btn-primary { background: var(--primary); color: var(--primary-foreground); }
    .btn-primary:hover { opacity: 0.92; }
    .btn-outline { background: transparent; color: var(--foreground); border-color: var(--border); }
    .btn-outline:hover { background: var(--accent, var(--muted)); }
    .link-muted { font-size: 0.82rem; color: var(--muted-foreground); text-decoration: none; }
    .link-muted:hover { color: var(--primary); }
    code { font-family: var(--font-mono, ui-monospace, monospace); font-size: 0.82em; background: var(--muted); padding: 1px 5px; border-radius: 4px; }
  </style>
</head>
<body>
  <div class="shell">
    <a class="brand" href="/">
      <span aria-hidden="true">🦩</span>
      <span>Flamingo</span>
    </a>
    ${input.body}
  </div>
</body>
</html>`;

  return new Response(html, {
    status: input.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; img-src 'self'; font-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "same-origin",
    },
  });
}

export async function handleTemplateUsePage(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = TEMPLATE_USE_RE.exec(url.pathname);
  if (!match || (request.method !== "GET" && request.method !== "POST")) return null;
  const ref = decodeURIComponent(match[1]!);

  // A navigation (the link, or the confirm form's POST): its response carries a refreshed cookie.
  let session: Awaited<ReturnType<typeof readBouncerSession>>["session"];
  let setCookie: string[];
  try {
    const result = await readBouncerSession(request, env, { refresh: true });
    session = result.session;
    setCookie = result.setCookie;
  } catch (err) {
    if (err instanceof BouncerSessionError) {
      const flg = toFlamingoError(err.cause);
      const res = renderThemedUsePage({
        title: "Use template",
        status: flg.status,
        orgTheme: null,
        body: `<main class="card"><div class="card-head"><h1>Could not load session</h1></div><div class="card-body"><p>${escapeHtml(flg.message)}</p><div class="actions"><a href="/" class="link-muted">Back to Console</a></div></div></main>`,
      });
      const out = new Response(res.body, res);
      out.headers.set("Cache-Control", "no-store");
      for (const cookie of err.setCookie) out.headers.append("Set-Cookie", cookie);
      return out;
    }
    throw err;
  }
  const withSessionCookie = (response: Response) => {
    const out = new Response(response.body, response);
    if (setCookie.length > 0) out.headers.set("Cache-Control", "no-store");
    for (const cookie of setCookie) out.headers.append("Set-Cookie", cookie);
    return out;
  };
  if (!session) {
    const loginUrl = new URL("/auth/login", url.origin);
    loginUrl.searchParams.set("return_to", url.pathname);
    return withSessionCookie(Response.redirect(loginUrl.toString(), 302));
  }

  let orgTheme: OrgThemeRecord | null = null;
  try {
    const [caller, theme] = await Promise.all([
      resolveAuthFromBouncerSession(env, session),
      env.ORG_DO.getByName(doNames.org(session.orgId))
        .getOrgTheme()
        .catch(() => null) as Promise<OrgThemeRecord | null>,
    ]);
    orgTheme = theme;

    if (request.method === "GET") {
      const template = await getVisibleTemplate(env, caller, ref);
      const starter = findBuiltinStarter(ref);
      const orgName = session.orgName ? `<strong>${escapeHtml(session.orgName)}</strong>` : "your organization";

      const badgeHtml = starter
        ? `<div class="badges">
            <span class="badge badge-primary">${escapeHtml(CATEGORY_LABELS[starter.category])}</span>
            ${starter.pages.length > 0 ? `<span class="badge">Live App</span>` : ""}
            ${starter.bindings.length > 0 ? `<span class="badge">${starter.bindings.length} Stored Binding${starter.bindings.length === 1 ? "" : "s"}</span>` : ""}
            ${starter.requiresConnections.map((c) => `<span class="badge badge-warn">Optional: ${escapeHtml(c)} connection</span>`).join("")}
          </div>`
        : `<div class="badges"><span class="badge badge-primary">Template</span></div>`;

      const highlightsHtml =
        starter && starter.highlights.length > 0
          ? `<ul class="highlights">${starter.highlights.map((h) => `<li><span class="dot" aria-hidden="true"></span><span>${escapeHtml(h)}</span></li>`).join("")}</ul>`
          : "";

      const detailSummary = starter
        ? `<div class="meta-strip">
            <span>Includes <strong>Security Rules</strong></span>
            ${starter.seed.length > 0 ? `<span>· <strong>${starter.seed.length}</strong> sample records</span>` : ""}
            ${starter.pages.length > 0 ? `<span>· <strong>${starter.pages.length}</strong> hosted site file${starter.pages.length === 1 ? "" : "s"}</span>` : ""}
          </div>`
        : "";

      return withSessionCookie(
        renderThemedUsePage({
          title: `Use ${template.title}`,
          orgTheme,
          body: `<main class="card">
            <div class="card-head">
              ${badgeHtml}
              <h1>Copy “${escapeHtml(template.title)}”?</h1>
              ${template.description ? `<p class="desc">${escapeHtml(template.description)}</p>` : ""}
            </div>
            <div class="card-body">
              <p>This creates a new isolated database in ${orgName} with the template&rsquo;s Security Rules, documents, and files. You&rsquo;ll be its owner.</p>
              ${highlightsHtml}
              ${detailSummary}
              <form method="post">
                <label>
                  <span class="field-label">Database name</span>
                  <input type="text" name="name" value="${escapeHtml(template.title)}" maxlength="64" placeholder="${escapeHtml(template.title)}">
                </label>
                <div class="actions">
                  <div class="actions-left">
                    <button type="submit" class="btn btn-primary">Create my copy</button>
                    <a href="/templates" class="btn btn-outline">Cancel</a>
                  </div>
                  <a href="/templates" class="link-muted">Browse all starters</a>
                </div>
              </form>
            </div>
          </main>`,
        }),
      );
    }

    if (!isPositivelySameOrigin(request, url)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Confirm the copy from its Flamingo page.");
    }

    let customName: string | undefined;
    const contentType = request.headers.get("Content-Type") ?? "";
    if (contentType.includes("application/x-www-form-urlencoded") || contentType.includes("multipart/form-data")) {
      const formData = await request.formData().catch(() => null);
      const rawName = formData?.get("name");
      if (typeof rawName === "string" && rawName.trim()) {
        customName = rawName.trim();
      }
    }

    const created = await createDatabase(env, caller, {
      template: ref,
      ...(customName ? { name: customName } : {}),
    });
    return withSessionCookie(
      Response.redirect(new URL(`/databases/${encodeURIComponent(created.id)}`, url.origin).toString(), 303),
    );
  } catch (err) {
    const flg = toFlamingoError(err);
    return withSessionCookie(
      renderThemedUsePage({
        title: "Use template",
        status: flg.status,
        orgTheme,
        body: `<main class="card">
          <div class="card-head">
            <h1>Could not use this template</h1>
          </div>
          <div class="card-body">
            <p>${escapeHtml(flg.message)}</p>
            ${flg.hint ? `<p>${escapeHtml(flg.hint)}</p>` : ""}
            <div class="actions">
              <a href="/templates" class="btn btn-outline">Browse starters</a>
              <a href="/" class="link-muted">Back to Console</a>
            </div>
          </div>
        </main>`,
      }),
    );
  }
}
