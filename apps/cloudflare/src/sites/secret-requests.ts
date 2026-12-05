import { doNames, FlamingoError, toFlamingoError } from "@flamingo/protocol";
import type { Env } from "../env.ts";
import type { SecretRequestInfo } from "../dos/database-do.ts";
import { isSameOriginRequest } from "../http.ts";
import { escapeHtml } from "./pages.ts";
import { htmlPage } from "../html-page.ts";
import { resolveSiteViewer } from "./viewer.ts";

/**
 * `/secrets/<tenantId>/<databaseId>/<requestId>`: a one-time page where a database owner types a
 * `$secret` value (an API key, an OAuth client secret) that an agent asked for with
 * `secrets_request`, so the value never passes through the agent.
 */
const SECRET_PAGE_RE = /^\/secrets\/([^/]+)\/([^/]+)\/([^/]+)$/;

export function secretRequestUrl(origin: string, tenantId: string, databaseId: string, requestId: string): string {
  return `${origin}/secrets/${encodeURIComponent(tenantId)}/${encodeURIComponent(databaseId)}/${encodeURIComponent(requestId)}`;
}

export async function handleSecretRequestPage(request: Request, env: Env, url: URL): Promise<Response | null> {
  const match = SECRET_PAGE_RE.exec(url.pathname);
  if (!match || (request.method !== "GET" && request.method !== "POST")) return null;
  const scope = { tenantId: decodeURIComponent(match[1]!), databaseId: decodeURIComponent(match[2]!) };
  const requestId = decodeURIComponent(match[3]!);
  try {
    const { auth } = await resolveSiteViewer(env, request, scope);
    if (auth.principalType === "anonymous") {
      const login = new URL("/auth/login", url.origin);
      login.searchParams.set("return_to", url.pathname);
      return Response.redirect(login.toString(), 302);
    }
    const db = env.DATABASE_DO.getByName(doNames.database(scope.tenantId, scope.databaseId));
    if (request.method === "GET") {
      return page(200, secretForm(await db.getSecretRequest(auth, requestId)));
    }
    if (!isSameOriginRequest(request, url)) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Submit the secret from its Flamingo page.");
    }
    const value = (await request.formData()).get("value");
    if (typeof value !== "string" || value.length === 0) {
      throw new FlamingoError("INVALID_QUERY", "Enter a value.");
    }
    const saved = await db.fulfillSecretRequest(auth, requestId, value);
    return page(
      200,
      `<h1>Saved</h1><p>The secret is stored in <code>${escapeHtml(saved.path)}</code> field <code>${escapeHtml(saved.field)}</code>. You can close this page.</p>`,
    );
  } catch (err) {
    const flg = toFlamingoError(err);
    return page(flg.status, `<h1>Could not save the secret</h1><p>${escapeHtml(flg.message)}</p><p>${escapeHtml(flg.hint)}</p>`);
  }
}

function secretForm(req: SecretRequestInfo): string {
  if (req.fulfilledAt !== null) return `<h1>Already set</h1><p>This secret was already entered. Ask the agent for a new link to change it.</p>`;
  if (req.expiresAt <= Date.now()) return `<h1>Link expired</h1><p>Ask the agent for a new link.</p>`;
  return `<h1>${escapeHtml(req.label ?? "Enter a secret")}</h1>
<p>Stored encrypted in <code>${escapeHtml(req.path)}</code> field <code>${escapeHtml(req.field)}</code>. Nobody can read it back, including agents and you; Flamingo only uses it to call the outside API.</p>
<form method="post">
<input type="password" name="value" autocomplete="off" required autofocus aria-label="Secret value">
<button type="submit">Save secret</button>
</form>`;
}

function page(status: number, body: string): Response {
  return htmlPage({ title: "Flamingo secret", status, body });
}
