import path from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { FakeIdentityProvider, type Person } from "./fake-identity-provider.ts";
import { deploySiteFiles } from "./site.ts";
import { WorkerProcess } from "./worker-process.ts";

const ORG = "bakers";
/** Who makes the sites, and somebody else in their organization. */
const OWNER: Person = { sub: "ada", name: "Ada", org_id: ORG, roles: ["admin"] };
const COLLEAGUE: Person = { sub: "bea", name: "Bea", org_id: ORG, roles: ["member"] };

interface ConsoleFixtures {
  identityProvider: FakeIdentityProvider;
  flamingo: WorkerProcess;
}

/** For tests of the Console: a Worker people sign in to through an identity provider of its own. */
export const test = base.extend<object, ConsoleFixtures>({
  identityProvider: [
    async ({}, use) => {
      const provider = await FakeIdentityProvider.start(OWNER);
      await use(provider);
      await provider.stop();
    },
    { scope: "worker" },
  ],
  flamingo: [
    async ({ identityProvider }, use, workerInfo) => {
      const dir = path.join(workerInfo.project.outputDir, `.workers/console-${workerInfo.workerIndex}`);
      const worker = await WorkerProcess.start({
        name: "console",
        stateDir: path.join(dir, "state"),
        logFile: path.join(dir, "worker.log"),
        env: identityProvider.workerEnv,
      });
      await use(worker);
      await worker.stop();
    },
    { scope: "worker", timeout: 120_000 },
  ],
  baseURL: async ({ flamingo }, use) => use(flamingo.url),
});

/** Sign in to the Console as an admin. */
export async function signIn(page: Page): Promise<void> {
  await page.goto("/auth/login?return_to=/console");
  await expect(page).toHaveURL(/\/console$/);
}

/** Sign in to the Console as a member of the organization who made none of its sites. */
export async function signInAsColleague(page: Page, identityProvider: FakeIdentityProvider): Promise<void> {
  identityProvider.person = COLLEAGUE;
  try {
    await signIn(page);
  } finally {
    identityProvider.person = OWNER;
  }
}

type Push = (files: Record<string, string>, options: { message: string; branch?: string }) => Promise<void>;

/** Sign in to the Console as an admin, and make a site there, with nothing pushed to it yet. */
export async function createSiteInConsole(
  page: Page,
  baseUrl: string,
  name: string,
): Promise<{ consoleUrl: string; liveUrl: string; push: Push }> {
  await signIn(page);
  const post = async <T>(url: string, data?: object): Promise<T> => {
    const res = await page.request.post(url, { data, headers: { Origin: baseUrl } });
    expect(res.status(), await res.text()).toBe(201);
    return (await res.json()) as T;
  };
  const [{ id: siteId, orgId }, { apiKey }] = await Promise.all([
    post<{ id: string; orgId: string }>("/api/console/sites", { name }),
    post<{ apiKey: string }>("/api/console/api-keys"),
  ]);
  return {
    consoleUrl: `/console/sites/${siteId}`,
    liveUrl: `/sites/${orgId}/${siteId}/`,
    push: (files, options) => deploySiteFiles({ baseUrl, orgId, token: apiKey }, siteId, files, options),
  };
}

export { expect } from "@playwright/test";
