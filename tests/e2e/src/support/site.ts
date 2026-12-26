import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { installPushHook } from "@flamingo/cli/push-hook";
import type { FrameLocator, Page } from "@playwright/test";
import { CLI, CLI_ENV } from "./cli.ts";
import { E2E_SECRETS, type Org } from "./flamingo.ts";

const execFileAsync = promisify(execFile);

/** What makes a site an app, which has to be built. */
const APP_ENTRIES = ["pages/index.tsx", "site/app.jsx"];

/**
 * Open a site (`/sites/:orgId/:siteId/`) as a signed-in organization member, with a single-site
 * preview cookie sealed under the Worker's `SESSION_SECRET` (real Bouncer sign-in is covered by
 * the Worker's integration tests).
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

/** Give `page` a site preview cookie for one site of `org`, as its owner (or an explicit org member). */
export async function signInToSite(
  page: Page,
  org: Pick<Org, "baseUrl" | "orgId" | "ownerUserId">,
  siteId: string,
  ttlMs = 5 * 60_000,
  viewer?: { uid?: string; name?: string; principalType?: "user" | "agent" },
): Promise<void> {
  const uid = viewer?.uid ?? org.ownerUserId;
  const principalType = viewer?.principalType ?? "user";
  const name = viewer?.name ?? "Owner";
  const token = await sealSitePreviewCookie(E2E_SECRETS.SESSION_SECRET, {
    v: 1,
    orgId: org.orgId,
    // `apps/cloudflare/src/sites/preview-token.ts` validates the cookie field name `databaseId`.
    databaseId: siteId,
    hideChrome: false,
    exp: Date.now() + ttlMs,
    auth: {
      orgId: org.orgId,
      principalType,
      uid,
      issuer: null,
      member: { id: `mem_${org.orgId}:${uid}`, roles: ["member"], siteGrants: ["*"] },
      siteRoles: [],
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

export function siteUrl(org: Pick<Org, "baseUrl" | "orgId">, siteId: string, route = "/"): string {
  return `${org.baseUrl}/sites/${org.orgId}/${siteId}${route}`;
}

/**
 * Deploy hosted site files and/or declarative config (`flamingo.rules`, `flamingo.jsonc`,
 * `bindings/*.ts`, `apis/*.jsonc`, `site/...`) via Git push to `refs/heads/main`, with the CLI's hook
 * that builds an app.
 * Fetches `origin/main` first so subsequent calls overlay changes on top of prior commits. With
 * `branch`, the commit goes to that branch instead.
 */
export async function deploySiteFiles(
  org: Pick<Org, "baseUrl" | "orgId" | "token">,
  siteId: string,
  files: Record<string, string | Uint8Array>,
  { message = "Deploy E2E site files", branch = "main" }: { message?: string; branch?: string } = {},
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "flamingo-e2e-site-"));
  const remoteUrl = `${org.baseUrl}/v1/orgs/${encodeURIComponent(org.orgId)}/sites/${encodeURIComponent(siteId)}/git`;
  const authHeader = `http.extraHeader=Authorization: Bearer ${org.token}`;
  const env = { ...process.env, ...CLI_ENV, FLAMINGO_CONFIG_DIR: join(dir, ".git/flamingo"), FLAMINGO_TOKEN: org.token };
  const git = (args: string[]) => execFileAsync("git", ["-c", authHeader, ...args], { cwd: dir, env });
  try {
    await git(["init", "-b", "main"]);
    await git(["config", "user.name", "E2E"]);
    await git(["config", "user.email", "e2e@flamingo.test"]);
    await git(["remote", "add", "origin", remoteUrl]);
    await git(["fetch", "origin", "main"]).catch(() => {});
    await git(["reset", "--hard", "FETCH_HEAD"]).catch(() => {});
    for (const [relPath, content] of Object.entries(files)) {
      const target = join(dir, relPath.replace(/^\/+/, ""));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    if (APP_ENTRIES.some((entry) => existsSync(join(dir, entry)))) await installPushHook({ cwd: dir }, `"${process.execPath}" "${CLI}" git pre-push "$@"`);
    await git(["add", "-A"]);
    await git(["commit", "--allow-empty", "-m", message]);
    await git(["push", "origin", `HEAD:refs/heads/${branch}`]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Wait until the page in a site's frame is on the screen. Before a new frame has painted, Chromium gives
 * a click there to the document around it, and the page never hears of it.
 */
export async function sitePainted(site: FrameLocator): Promise<void> {
  await site.locator("body").evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}
