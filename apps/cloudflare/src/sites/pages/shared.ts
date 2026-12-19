import { doNames, type OrgThemeRecord } from "@flamingo/protocol";
import type { Env } from "../../env.ts";
import type { ServerTiming } from "../../lib/server-timing.ts";

export function databaseStub(env: Env, orgId: string, databaseId: string) {
  return env.DATABASE_DO.getByName(doNames.database(orgId, databaseId));
}

export function loadTheme(env: Env, orgId: string, timing: ServerTiming) {
  return timing.measure("theme", () =>
    env.ORG_DO.getByName(doNames.org(orgId)).getOrgThemeState() as Promise<{
      record: OrgThemeRecord | null;
      version: number;
    }>,
  );
}

export function isHtml(contentType: string): boolean {
  return contentType.toLowerCase().includes("text/html");
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** JSON safe to embed in a `<script type="application/json">` element. */
export function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}
