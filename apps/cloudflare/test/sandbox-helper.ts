import { doNames } from "@flamingo/protocol";
import type { SiteAddress } from "../src/site-files/manifest.ts";
import { mintSandboxToken, type SandboxPageGrant } from "../src/sites/sandbox-token.ts";
import { env } from "./env.ts";

/** The token the shell gives a page of the site as it is now. */
export async function liveSandboxToken(
  { orgId, databaseId }: SiteAddress,
  options: Partial<SandboxPageGrant> = {},
): Promise<string> {
  const version = await env.DATABASE_DO.getByName(doNames.site(orgId, databaseId)).liveSiteVersion();
  return mintSandboxToken(env, { orgId, databaseId, version, siteName: "Site", themeVersion: 0, ...options });
}
