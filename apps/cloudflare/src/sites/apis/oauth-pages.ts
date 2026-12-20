import { API_CONNECTED_MESSAGE } from "@flamingo/protocol";
import { getAtFieldPath, toBase64Url } from "@flamingo/core";
import { denied, type Consumer, type Registration } from "../../dos/connections.ts";
import { probeProvider, providerFor } from "../../dos/shared-api.ts";
import { htmlPage } from "../../html-page.ts";
import { buildCookieHeader } from "../../http.ts";
import { describeRequest } from "../connections.ts";
import { escapeHtml } from "../pages.ts";
import { API_OAUTH_CALLBACK_PATH } from "./shared.ts";

export const OAUTH_STATE_COOKIE = "flg_api_oauth";
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export function renderConsentPage(opts: {
  siteName: string;
  label: string;
  consumer: Consumer;
  provider: string;
  maintainers: Array<string | null | undefined>;
  isGoogleWorkspace: boolean;
  ticket: string;
}): Response {
  const { siteName, label, consumer, provider, maintainers, isGoogleWorkspace, ticket } = opts;
  return htmlPage({
    title: "Approve account access",
    body: `<main style="overflow-wrap:anywhere">
        <strong style="color:#e5487f">Flamingo · Account access</strong>
        <h1>Allow ${siteName} to use ${label}?</h1>
        ${describeRequest(consumer)}
        <p>${provider} application maintained by ${escapeHtml(maintainers.filter(Boolean).join(", ") || "an organization member")}</p>
        ${isGoogleWorkspace ? "<p>Google also provides your account identity and email for account matching.</p>" : ""}
        <p>Continue to ${provider} to verify your account and permissions for ${siteName}.</p>
        <form method="post"><input type="hidden" name="ticket" value="${escapeHtml(ticket)}">
        <button name="decision" value="authorize">Continue to ${provider}</button>
        <button name="decision" value="cancel" style="background:transparent;color:inherit;border:1px solid #8886">Cancel</button></form></main>`,
  });
}

export function renderAuthorizeRedirectPage(
  authorizeUrl: URL,
  sealedState: string,
  cookieName: string,
  secure: boolean,
): Response {
  // A page, not a redirect: it cuts the popup's link to the site's shell before going to the
  // provider, so the provider's pages can never reach (or navigate) the shell's window.
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const target = JSON.stringify(authorizeUrl.toString()).replaceAll("<", "\\u003c");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Signing in…</title><p>Signing in…</p>
<script nonce="${nonce}">window.opener = null; location.replace(${target});</script>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": buildCookieHeader(cookieName, sealedState, {
          maxAge: OAUTH_STATE_TTL_MS / 1000,
          secure,
          path: API_OAUTH_CALLBACK_PATH,
        }),
      },
    },
  );
}

export async function providerIdentity(
  registration: Registration,
  accessToken: string,
  response: Record<string, unknown>,
) {
  if (registration.kind !== "oauth2") denied();
  const provider = providerFor(registration);
  const identity = provider?.oauth?.identity;
  let profile = response;
  if (identity?.source !== "token_response") {
    const endpoint =
      provider?.probe ?? (registration.userInfoUrl && { url: registration.userInfoUrl, method: "GET" as const });
    // Without a stable identity never carry old consents over to a new authorization.
    if (!endpoint) return { subject: crypto.randomUUID(), label: registration.host };
    const result = await probeProvider(endpoint, registration, accessToken).catch(() => null);
    if (!result?.ok || !result.data) denied("Could not verify your provider identity.");
    profile = result.data;
  }
  const subject = getAtFieldPath(profile, identity?.subjectPath ?? registration.subjectField ?? "sub");
  const labelPath = identity ? identity.labelPath : registration.labelField ?? "email";
  const label = labelPath && getAtFieldPath(profile, labelPath);
  if (!(typeof subject === "string" && subject.trim()) && !Number.isSafeInteger(subject)) {
    denied("The provider did not identify the account.");
  }
  return { subject: String(subject), label: typeof label === "string" && label.trim() ? label : registration.host };
}

export function callbackPage(
  status: number,
  title: string,
  message: string,
  apiId: string | null,
  setCookie: string,
  databaseId?: string,
): Response {
  const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
  const notify = apiId
    ? `<script nonce="${nonce}">
// The popup cut its opener (see the connect page): tell the site's shell over a same-origin channel.
new BroadcastChannel(${JSON.stringify(API_CONNECTED_MESSAGE)}).postMessage(${JSON.stringify({ apiId, databaseId }).replaceAll("<", "\\u003c")});
setTimeout(() => window.close(), 300);
</script>`
    : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.25rem;color:#1f2330}h1{font-size:1.25rem}</style>
</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${notify}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
      ...(setCookie ? { "Set-Cookie": setCookie } : {}),
    },
  });
}
