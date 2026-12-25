import { isWebhookAuthentic } from "@flamingo/core";
import {
  doNames,
  FlamingoError,
  isValidApiId,
  isValidSiteId,
  MAX_WEBHOOK_BODY_BYTES,
  toFlamingoError,
  WEBHOOK_SECRET_FIELD,
  type ApiWebhook,
  type WebhookEvent,
} from "@flamingo/protocol";
import { databaseCodeRunner } from "../code/service.ts";
import { bindingCallSource } from "../dos/binding-call.ts";
import { serviceAuth } from "../dos/service-auth.ts";
import type { Env } from "../env.ts";
import { readBoundedBytes } from "../http.ts";

/**
 * `POST /webhooks/:orgId/:siteId/:apiId`: a call from an outside API, for the binding's method its
 * manifest (`apis/<id>.jsonc`, `webhook`) names. Anyone can post here, so nothing runs, and nothing
 * is counted, before the request has shown that the service sent it.
 */

const WEBHOOK_RE = /^\/webhooks\/(org_[A-Za-z0-9_-]{1,80})\/([^/]+)\/([^/]+)$/;

/** Headers the method does not get: they are about the way here, or are credentials for Flamingo. */
const WITHHELD_HEADERS = /^(cookie|authorization|forwarded|via|x-real-ip|true-client-ip|cf-.*|x-forwarded-.*|x-flamingo-.*)$/;

export async function handleWebhookRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith("/webhooks/")) return null;
  const [, orgId, siteId, apiId] = WEBHOOK_RE.exec(url.pathname) ?? [];
  if (!orgId || !siteId || !apiId || !isValidSiteId(siteId) || !isValidApiId(apiId)) throw noWebhook();
  if (request.method !== "POST") {
    return Response.json(new FlamingoError("INVALID_QUERY", "Webhooks are posted.").toEnvelope(), { status: 405, headers: { Allow: "POST" } });
  }
  const body = await readBoundedBytes(request.body, MAX_WEBHOOK_BODY_BYTES + 1);
  if (!body) throw new FlamingoError("DOCUMENT_TOO_LARGE", `A webhook's body is limited to ${MAX_WEBHOOK_BODY_BYTES} bytes.`);

  const found = await env.DATABASE_DO.getByName(doNames.site(orgId, siteId)).getApiWebhook(apiId).catch((err: unknown) => {
    // A site that does not exist has no webhook either.
    if (toFlamingoError(err).code === "NOT_FOUND") return null;
    throw err;
  });
  if (!found) throw noWebhook();
  const { webhook, secret } = found;
  if (secret === null) {
    throw new FlamingoError("API_NOT_CONNECTED", "This webhook has no secret yet, so nothing sent to it can be trusted.", {
      hint: `An owner of the site enters it: flamingo apis request-secret flamingo:apis/${apiId} ${WEBHOOK_SECRET_FIELD}.`,
    });
  }
  const headers = Object.fromEntries(request.headers);
  if (!(await isWebhookAuthentic(webhook.verify, secret, { headers, body }, Date.now()))) {
    throw new FlamingoError("UNAUTHENTICATED", "This request does not show that the webhook's sender made it.", {
      hint: "Check that the secret entered in Flamingo is the sender's, and that `webhook.verify` in the API's manifest describes how it signs.",
    });
  }

  const event: WebhookEvent = {
    api: apiId,
    headers: Object.fromEntries(Object.entries(headers).filter(([name]) => !WITHHELD_HEADERS.test(name) && !isToken(webhook, name))),
    query: Object.fromEntries(url.searchParams),
    body: new TextDecoder().decode(body),
    receivedAt: new Date().toISOString(),
  };
  return answerOf(await callMethod(env, url.origin, { orgId, databaseId: siteId }, webhook, event));
}

/** Whether header `name` holds the secret itself. */
function isToken({ verify }: ApiWebhook, name: string): boolean {
  return verify.type === "token" && verify.header.toLowerCase() === name;
}

/** Call the method in a run of its own. A failure is in the site's log; its sender only learns to try again. */
async function callMethod(env: Env, origin: string, site: { orgId: string; databaseId: string }, webhook: ApiWebhook, event: WebhookEvent): Promise<unknown> {
  const auth = serviceAuth({
    orgId: site.orgId,
    uid: `sys_webhook:${event.api}`,
    name: `Webhook: ${event.api}`,
    scopes: ["data:read", "data:write", "code:execute"],
  });
  const source = bindingCallSource(webhook.bindingName, webhook.method, [`return call(JSON.parse(${JSON.stringify(JSON.stringify(event))}));`]);
  try {
    return (await databaseCodeRunner(env, origin, site).execute(auth, source)).result;
  } catch (err) {
    const { code } = toFlamingoError(err);
    if (code === "QUOTA_EXCEEDED") throw err;
    throw new FlamingoError("INTERNAL_ERROR", "The webhook's method failed. The site's log says why.", {
      hint: "Owners of the site read it with logs_read({ sources: ['code'] }). Send the request again once it is fixed.",
    });
  }
}

/**
 * What the method returned, as the answer. It comes from this origin, where people are signed in,
 * so it is never something a browser would run or render.
 */
function answerOf(result: unknown): Response {
  const { status, body } = (result !== null && typeof result === "object" ? result : {}) as { status?: unknown; body?: unknown };
  const code = typeof status === "number" && Number.isInteger(status) && status >= 200 && status <= 599 ? status : body === undefined ? 204 : 200;
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" };
  if (body === undefined || code === 204 || code === 205 || code === 304) return new Response(null, { status: code, headers });
  return typeof body === "string"
    ? new Response(body, { status: code, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } })
    : Response.json(body, { status: code, headers });
}

function noWebhook(): FlamingoError {
  return new FlamingoError("NOT_FOUND", "There is no such webhook.", {
    hint: "Its URL is in apis_manage({ action: 'list' }), once the API's manifest with a `webhook` is deployed.",
  });
}
