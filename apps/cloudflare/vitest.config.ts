import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      // Test the built Worker: the TanStack Start entry only resolves through the app's Vite build.
      main: "./.cloudflare/output/v1/workers/default/bundle/index.js",
      miniflare: {
        bindings: {
          SECRETS_KEY: "test-secrets-key",
          SESSION_SECRET: "test-session-secret",
          BOUNCER_ADMINS: "admin@example.com",
          // Test-only origin key seed (32 bytes of 0x07), so `/.well-known/bouncer.json` publishes a key.
          BOUNCER_ORIGIN_SEED: "bqs_BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
          // Keep unit tests hermetic/offline; default-extension seeding is tested explicitly with a local R2 cache.
          FEATURED_EXTENSIONS: "",
        },
      },
    }),
  ],
});
