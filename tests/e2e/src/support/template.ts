import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, type FrameLocator, type Page } from "@playwright/test";
import { runCli } from "./cli.ts";
import type { Org } from "./flamingo.ts";
import { signInToSite, siteUrl } from "./site.ts";

const execFileAsync = promisify(execFile);
export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

/** Every file under `dir` with its size and modification time: what the CLI must leave alone. */
async function snapshot(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((e) => e.isFile())
      .map(async (e) => {
        const path = join(e.parentPath, e.name);
        const s = await stat(path);
        return `${path} ${s.size} ${s.mtimeMs}`;
      }),
  );
  return files.sort();
}

/** A new site with `template` (a directory under templates/) deployed via Git by the CLI, seed included. */
export async function installTemplate(org: Org, template: string, seed = true): Promise<string> {
  const dir = join(REPO, "templates", template);
  const before = await snapshot(dir);
  // A temp home and standalone Git copy so nothing of whoever runs the tests or the monorepo applies.
  const workRoot = await mkdtemp(join(tmpdir(), "flamingo-e2e-cli-"));
  const home = join(workRoot, "home");
  const projectDir = join(workRoot, template);
  const cliEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    FLAMINGO_URL: org.baseUrl,
    FLAMINGO_TOKEN: org.token,
    FLAMINGO_ORG_ID: org.orgId,
  };
  let siteId = "";
  try {
    await cp(dir, projectDir, { recursive: true });
    const git = (args: string[]) => execFileAsync("git", args, { cwd: projectDir });
    await git(["init", "-b", "main"]);
    await git(["config", "user.name", "E2E"]);
    await git(["config", "user.email", "e2e@flamingo.test"]);
    await git(["add", "-A"]);
    await git(["commit", "-m", `Initial ${template} commit`]);

    const deployOut = await runCli(["deploy", projectDir, "--create", "--name", template], cliEnv);
    const deployed = JSON.parse(deployOut) as { deployed: boolean; siteId: string };
    expect(deployed).toMatchObject({ deployed: true });
    expect(deployed.siteId.startsWith("site_")).toBe(true);
    siteId = deployed.siteId;

    if (seed) {
      const seedOut = await runCli(["seed", projectDir, "--site", siteId], cliEnv);
      expect(JSON.parse(seedOut)).toMatchObject({ siteId });
    }
  } finally {
    await rm(workRoot, { recursive: true, force: true });
  }
  // Deploying from a copy never writes into templates/.
  expect(await snapshot(dir)).toEqual(before);
  return siteId;
}

/**
 * Open the template's site as the organization's admin, viewing as a member (Security Rules apply) unless
 * it is for its owners only, and collect what the page and its shell log as errors (none are expected).
 */
export async function openSite(page: Page, org: Org, siteId: string, as: "member" | "owner" = "member"): Promise<{ site: FrameLocator; errors: string[] }> {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await signInToSite(page, org, siteId, 5 * 60_000);
  await page.goto(siteUrl(org, siteId, as === "member" ? "/?viewAs=member" : "/"));
  return { site: page.frameLocator("#flamingo-site"), errors };
}
