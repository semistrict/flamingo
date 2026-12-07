import path from "node:path";
import type { FullConfig } from "@playwright/test";
import { buildWorker, REPO_DIR } from "./worker-process.ts";

/**
 * Build this checkout's Worker once (browser bundle + `e2e`-mode Worker build) before any test
 * serves it. `FLAMINGO_E2E_SKIP_BUILD=1` reuses the build already there.
 */
export default async function globalSetup(config: FullConfig): Promise<void> {
  if (process.env.FLAMINGO_E2E_SKIP_BUILD === "1") return;
  const outputDir = config.projects[0]?.outputDir ?? path.join(REPO_DIR, "tests/e2e/test-results");
  const logFile = path.join(path.dirname(outputDir), "build.log");
  console.log(`Building the Worker (e2e mode); log: ${logFile}`);
  await buildWorker(REPO_DIR, logFile);
}
