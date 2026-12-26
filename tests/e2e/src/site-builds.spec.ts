import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { runCli } from "./support/cli.ts";
import { expect, test } from "./support/fixtures.ts";
import { bootstrapOrg, createSite, type Org } from "./support/flamingo.ts";
import { deploySiteFiles, signInToSite, siteUrl } from "./support/site.ts";

const execFileAsync = promisify(execFile);

/** What `site.build` runs: the page and its script from `src/`, into a directory Git ignores. */
const BUILD_SCRIPT = `
import { cpSync, mkdirSync } from "node:fs";
mkdirSync("dist/assets", { recursive: true });
cpSync("src/index.html", "dist/index.html");
cpSync("src/app.js", "dist/assets/app.js");
`;

interface Project {
  /** Commit a version of the page, which shows its name from a script of its own. */
  commit(version: string): Promise<void>;
  flamingo<T>(...args: string[]): Promise<T>;
  git: Git;
}

/** Runs Git in a repository, and answers what it printed. */
type Git = (...args: string[]) => Promise<string>;

async function createRepo(dir: string, files: Record<string, string>): Promise<Git> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  const git: Git = async (...args) => (await execFileAsync("git", args, { cwd: dir })).stdout;
  await git("init", "-b", "main");
  await git("config", "user.name", "E2E");
  await git("config", "user.email", "e2e@flamingo.test");
  return git;
}

async function createProject(org: Org, siteId: string, root: string): Promise<Project> {
  const dir = join(root, "project");
  const git = await createRepo(dir, {
    ".gitignore": "dist/\n",
    "flamingo.jsonc": JSON.stringify({ name: "built", site: { dir: "dist", build: "node build.mjs" } }),
    "build.mjs": BUILD_SCRIPT,
    "src/index.html": `<!doctype html><title>Built</title><h1></h1><script src="./assets/app.js"></script>`,
  });
  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, ".config"),
    FLAMINGO_CONFIG_DIR: join(root, "flamingo"),
    FLAMINGO_URL: org.baseUrl,
    FLAMINGO_TOKEN: org.token,
    FLAMINGO_ORG_ID: org.orgId,
    FLAMINGO_SITE_ID: siteId,
  };
  return {
    git,
    async commit(version) {
      await writeFile(join(dir, "src/app.js"), `document.querySelector("h1").textContent = ${JSON.stringify(version)};`);
      await git("add", "-A");
      await git("commit", "-m", version);
    },
    async flamingo<T>(...args: string[]) {
      const [command, ...rest] = args;
      return JSON.parse(await runCli(command === "deploy" ? ["deploy", dir, ...rest] : args, env)) as T;
    },
  };
}

test("the output of site.build goes live outside Git, and an earlier build can be brought back", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url);
  const siteId = await createSite(org, "Built site");
  await signInToSite(page, org, siteId);
  const expectVersion = async (version: string) => {
    await page.goto(siteUrl(org, siteId));
    await expect(page.frameLocator("#flamingo-site").locator("h1")).toHaveText(version);
  };
  const root = await mkdtemp(join(tmpdir(), "flamingo-e2e-builds-"));
  try {
    const project = await createProject(org, siteId, root);
    const deploy = async (version: string) => {
      await project.commit(version);
      const { build } = await project.flamingo<{ build: { id: string; live: boolean } }>("deploy");
      expect(build.live).toBe(true);
      await expectVersion(version);
      return build.id;
    };

    const first = await deploy("First");
    const second = await deploy("Second");
    await project.flamingo("site", "publish-build", "--build-id", first);
    await expectVersion("First");
    const kept = await project.flamingo<{ liveBuildId: string; builds: Array<{ id: string }> }>("site", "inspect", "builds");
    expect(kept.liveBuildId).toBe(first);
    expect(kept.builds.map((build) => build.id).sort()).toEqual([first, second].sort());

    // A plain push leaves the pages alone: Git has only their source.
    await project.commit("Third");
    await project.git(...pushArgs(org, siteId, "HEAD:refs/heads/main"));
    await expectVersion("First");

    // CLI 0.7.0 pushed the built files, in a commit of their own, to a ref of their own.
    const sourceCommit = (await project.git("rev-parse", "HEAD")).trim();
    const oldDeploy = await createRepo(join(root, "old-deploy"), {
      ".flamingo-deploy.json": JSON.stringify({ sourceCommit }),
      "index.html": "<!doctype html><h1>Third</h1>",
    });
    await oldDeploy("add", "-A");
    await oldDeploy("commit", "-m", "Deploy");
    await oldDeploy(...pushArgs(org, siteId, "+HEAD:refs/flamingo/deploy"));
    await expectVersion("Third");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a browser that comes back has the site's files already, until the next deploy", async ({ page, flamingo }) => {
  const org = await bootstrapOrg(flamingo.url);
  const siteId = await createSite(org, "Kept files");
  await signInToSite(page, org, siteId);
  const deploy = (version: string) =>
    deploySiteFiles(org, siteId, {
      "site/index.html": `<!doctype html><h1></h1><script src="./app.js"></script>`,
      "site/app.js": `document.querySelector("h1").textContent = ${JSON.stringify(version)};`,
    });
  /** Opens the site, and tells one answer of the server to the script's request from another. */
  const visit = async (version: string) => {
    const script = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/app.js"));
    await page.goto(siteUrl(org, siteId));
    await expect(page.frameLocator("#flamingo-site").locator("h1")).toHaveText(version);
    const response = await script;
    return { url: response.url(), answer: (await response.allHeaders())["server-timing"] };
  };

  await deploy("First");
  const first = await visit("First");
  expect(first.answer).toBeTruthy();
  expect(await visit("First")).toEqual(first);
  await deploy("Second");
  expect((await visit("Second")).url).not.toBe(first.url);
});

function pushArgs(org: Org, siteId: string, refspec: string): string[] {
  const url = `${org.baseUrl}/v1/orgs/${org.orgId}/sites/${siteId}/git`;
  return ["-c", `http.extraHeader=Authorization: Bearer ${org.token}`, "push", url, refspec];
}
