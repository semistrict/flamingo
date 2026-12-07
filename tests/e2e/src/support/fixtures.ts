import path from "node:path";
import { test as base } from "@playwright/test";
import { WorkerProcess } from "./worker-process.ts";

/**
 * `flamingo`: this checkout's built Worker, one per Playwright worker process, with fresh state.
 * Tests on it stay independent by each creating its own organization and databases; tests that
 * restart a Worker or need other bindings start their own (`WorkerProcess.start`).
 * `baseURL` (and so `page.goto("/...")`) points at it.
 */
export const test = base.extend<{ stateRoot: string }, { flamingo: WorkerProcess }>({
  flamingo: [
    async ({}, use, workerInfo) => {
      const dir = path.join(workerInfo.project.outputDir, `.workers/shared-${workerInfo.workerIndex}`);
      const worker = await WorkerProcess.start({
        name: `shared-${workerInfo.workerIndex}`,
        stateDir: path.join(dir, "state"),
        logFile: path.join(dir, "worker.log"),
      });
      await use(worker);
      await worker.stop();
    },
    // Starting `vite preview` and its runtime takes seconds; well within this.
    { scope: "worker", timeout: 120_000 },
  ],
  baseURL: async ({ flamingo }, use) => use(flamingo.url),
  /** A directory for this test's own Workers' state and logs (kept in its output for inspection). */
  stateRoot: async ({}, use, testInfo) => use(testInfo.outputPath("workers")),
});

export { expect } from "@playwright/test";
