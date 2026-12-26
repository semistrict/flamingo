import { defineConfig } from "@playwright/test";

/**
 * Global setup builds the Worker (`e2e` build mode, which declares the test-only bindings: see
 * `apps/cloudflare/cloudflare.config.ts`). Each Playwright worker then serves that build with
 * fresh state (`src/support/fixtures.ts`); tests that restart a Worker, serve another version or
 * need a fake AWS start their own. Tests whose real work takes longer than the default (large
 * uploads, building the previous version) set their own timeout, saying why.
 */
export default defineConfig({
  testDir: "./src",
  globalSetup: "./src/support/global-setup.ts",
  timeout: 60_000,
  retries: 0,
  workers: process.env.FLAMINGO_E2E_WORKERS ? Number(process.env.FLAMINGO_E2E_WORKERS) : 2,
  reporter: [["list"]],
  use: {
    // All of Chromium, as people have it. Without this, it is a headless shell, which crashes where a page in a sandboxed frame fades into another.
    channel: "chromium",
    headless: true,
  },
});
