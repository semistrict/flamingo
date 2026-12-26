import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { defaultSiteDir } from "@flamingo/core";
import { DEFAULT_SITE_DIR, type SiteProjectManifest } from "@flamingo/protocol";

/** The directory of the site of the project in `projectDir`, as its `flamingo.jsonc` or its files say. It may not exist. */
export async function siteDirOf(projectDir: string, site: SiteProjectManifest["site"]): Promise<string> {
  if (site?.dir !== undefined) return site.dir;
  return (await defaultSiteDir((dir) => readdir(join(projectDir, dir)).catch(() => null))) ?? DEFAULT_SITE_DIR;
}
