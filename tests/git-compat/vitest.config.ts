import { defineConfig } from "vitest/config";

// Every test here drives real `git` processes against two servers, so 5 s is not a sign of a hang.
export default defineConfig({
  test: { testTimeout: 120_000, hookTimeout: 60_000 },
});
