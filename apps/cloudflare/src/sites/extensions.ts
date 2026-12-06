import {
  doNames,
  EXT_APPEARANCE_MESSAGE,
  renderShellThemeHeadMarkup,
  type AuthContext,
  type OrgThemeRecord,
  type PageThemeMode,
} from "@flamingo/protocol";
import type { Env } from "../env.ts";
import { extensionR2Prefix, guessExtensionContentType } from "../extensions.ts";
import { jsonError } from "../http.ts";
import { sealJson, unsealJson } from "../sealed.ts";
import { SANDBOX_RESOURCE_HEADERS, sandboxCsp } from "./security.ts";
import { SANDBOX_TOKEN_TTL_MS } from "./sandbox-token.ts";
import { currentSiteAuth } from "./viewer.ts";

/**
 * Serves unpacked extension static assets from R2 at `/sandbox-ext/<token>/<assetPath>`
 * inside an opaque-origin sandbox (`connect-src 'none'`, zero cookies), automatically
 * injecting the org's `:root` theme CSS variables and live appearance listener into HTML entries.
 */

interface ExtSandboxTokenPayload {
  v: 1;
  sha256: string;
  extensionId: string;
  tenantId: string;
  databaseId: string;
  themeMode: PageThemeMode;
  auth: AuthContext;
  exp: number;
}

const SANDBOX_EXT_RE = /^\/sandbox-ext\/([^/]+)(?:\/(.*))?$/;

export function mintExtSandboxToken(
  env: Env,
  input: {
    sha256: string;
    extensionId: string;
    tenantId: string;
    databaseId: string;
    themeMode: PageThemeMode;
    auth: AuthContext;
  },
): Promise<string> {
  return sealJson(env, "ext-sandbox-token", {
    v: 1,
    ...input,
    exp: Date.now() + SANDBOX_TOKEN_TTL_MS,
  } satisfies ExtSandboxTokenPayload);
}

export async function readExtSandboxToken(env: Env, token: string): Promise<ExtSandboxTokenPayload | null> {
  const payload = await unsealJson<ExtSandboxTokenPayload>(env, "ext-sandbox-token", token);
  if (!payload || payload.v !== 1 || payload.exp <= Date.now()) return null;
  return payload;
}

export async function handleExtensionSandboxRequest(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const match = SANDBOX_EXT_RE.exec(url.pathname);
  if (!match) return null;

  const headers = new Headers({ ...SANDBOX_RESOURCE_HEADERS, "Content-Security-Policy": sandboxCsp(env) });
  const token = match[1]!;
  const rawPath = (match[2] ?? "").replace(/^\/+/, "");
  if (!rawPath || rawPath.includes("..") || rawPath.includes("\\")) {
    headers.set("Content-Type", "text/plain; charset=utf-8");
    return new Response("Invalid extension asset path", { status: 400, headers });
  }

  const payload = await readExtSandboxToken(env, token);
  if (!payload) {
    headers.set("Content-Type", "text/plain; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    return new Response("Extension sandbox token expired", { status: 403, headers });
  }

  try {
    await currentSiteAuth(env, payload.auth, payload.databaseId);
  } catch (err) {
    headers.set("Cache-Control", "no-store");
    return jsonError(err, headers);
  }

  const r2Key = `${extensionR2Prefix(payload.sha256)}/dist/${rawPath}`;
  const obj = await env.ASSETS_BUCKET.get(r2Key);
  if (!obj) {
    headers.set("Content-Type", "text/plain; charset=utf-8");
    return new Response("Extension asset not found", { status: 404, headers });
  }

  const contentType = obj.httpMetadata?.contentType || guessExtensionContentType(rawPath);
  const isHtml = contentType.toLowerCase().includes("text/html");
  headers.set("Content-Type", contentType);

  if (!isHtml) {
    const etag = `"ext-${payload.sha256.slice(0, 16)}-${rawPath}"`;
    headers.set("ETag", etag);
    headers.set("Cache-Control", "private, max-age=31536000, immutable");
    if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });
    return new Response(request.method === "HEAD" ? null : obj.body, { headers });
  }

  const themeState = (await env.ORG_DO.getByName(doNames.org(payload.tenantId)).getOrgThemeState()) as {
    record: OrgThemeRecord | null;
    version: number;
  };
  const etag = `"ext-${payload.sha256.slice(0, 16)}-t${themeState.version}-${payload.themeMode}"`;
  headers.set("ETag", etag);
  headers.set("Cache-Control", "private, max-age=0, must-revalidate");
  if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });
  if (request.method === "HEAD") return new Response(null, { headers });

  const html = await obj.text();
  const themeMarkup = renderShellThemeHeadMarkup(themeState.record, payload.themeMode);
  const extSandboxBase = `/sandbox-ext/${token}`;
  const appearanceBootstrap = `<script>(()=>{const B=${JSON.stringify(extSandboxBase)};const O=new URL(location.href).origin;addEventListener("message",(e)=>{if(e.source!==parent||e.origin!==O)return;const d=e.data;if(!d||d.sandboxBase!==B||d.type!==${JSON.stringify(EXT_APPEARANCE_MESSAGE)})return;if(d.appearance==="dark"||d.appearance==="light")document.documentElement.dataset.flamingoAppearance=d.appearance;else delete document.documentElement.dataset.flamingoAppearance;});})();</script>`;
  const injected = `${themeMarkup}${appearanceBootstrap}`;
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
  const out = headMatch
    ? html.slice(0, headMatch.index + headMatch[0].length) + injected + html.slice(headMatch.index + headMatch[0].length)
    : `<head>${injected}</head>${html}`;

  return new Response(out, { headers });
}
