import { defineConfig } from "@playwright/test";

const PORT = 8799;

export default defineConfig({
  testDir: "./src",
  timeout: 60_000,
  retries: 0,
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    headless: true,
  },
  webServer: {
    // Serve the built Worker; the `e2e` mode declares PLATFORM_ADMIN_SECRET (see cloudflare.config.ts).
    command: `pnpm --filter @flamingo/cloudflare run build:browser && pnpm --filter @flamingo/cloudflare exec vite build --mode e2e && pnpm --filter @flamingo/cloudflare exec vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
    env: { PLATFORM_ADMIN_SECRET: "e2e-secret", SECRETS_KEY: "e2e-secrets-key", SESSION_SECRET: "e2e-session-secret" },
    url: `http://127.0.0.1:${PORT}/llms.txt`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
