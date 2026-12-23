import type { Page } from "@playwright/test";
import { E2E_SECRETS, type Org } from "./flamingo.ts";

/**
 * Open a database's hosted site (`/sites/:orgId/:databaseId/`) as a signed-in organization member,
 * with a single-database site preview cookie sealed under the Worker's `SESSION_SECRET` (real
 * Bouncer sign-in is covered by the Worker's integration tests).
 */

async function sealSitePreviewCookie(secret: string, payload: unknown): Promise<string> {
  const enc = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(`flamingo:site-preview\u0000${secret}`));
  const key = await crypto.subtle.importKey("raw", hash, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(payload)));
  const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
  return `${b64u(iv)}.${b64u(new Uint8Array(ct))}`;
}

/** Give `page` a site preview cookie for one database of `org`, as its owner (or an explicit org member). */
export async function signInToSite(
  page: Page,
  org: Pick<Org, "baseUrl" | "orgId" | "ownerUserId">,
  databaseId: string,
  ttlMs = 5 * 60_000,
  viewer?: { uid?: string; name?: string; principalType?: "user" | "agent" },
): Promise<void> {
  const uid = viewer?.uid ?? org.ownerUserId;
  const principalType = viewer?.principalType ?? "user";
  const name = viewer?.name ?? "Owner";
  const token = await sealSitePreviewCookie(E2E_SECRETS.SESSION_SECRET, {
    v: 1,
    orgId: org.orgId,
    databaseId,
    hideChrome: false,
    exp: Date.now() + ttlMs,
    auth: {
      orgId: org.orgId,
      principalType,
      uid,
      issuer: null,
      member: { id: `mem_${org.orgId}:${uid}`, roles: ["member"], dbGrants: ["*"] },
      dbRoles: [],
      agent: null,
      session: null,
      claims: { name },
      scopes: ["*"],
    },
  });
  await page.context().addCookies([
    { name: "flg_site_preview", value: encodeURIComponent(token), url: org.baseUrl, httpOnly: true, sameSite: "Lax" },
  ]);
}

export function siteUrl(org: Org, databaseId: string, route = "/"): string {
  return `${org.baseUrl}/sites/${org.orgId}/${databaseId}${route}`;
}
