import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

/** Generated for these tests only; it protects nothing. */
const TEST_WORKLOAD_IDENTITY_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDTG+4OnH9ZCztm
RtrOIXHcpWGZVU2H6qL5awt+8cPR6b6wAbJeB+C4qTZgmpkT0Ov/E4tJBkjV08F0
XS+4zj1BEjfm6pSxuQfsE5/3u+N+LgHpMJ5vtwvtdPLLWRfX0BvmCMSvFouVuC1P
3n/v8EtySKd6YlWIvpFpSjfbWSRh0jF2LMtJFeBvFOUx8BDK0xYwvCMB2UWE96v+
BEYpVLJ3U8tezY00jSD7vJycOWyIeYZvc7yFxMQeYaUcKCHJTrLnuoV/xrdWAzs/
4/PAgIZqBuVNneuOvgw3GiuixnlJ4n9y4czzvdbCj37kSM/uPdnrQU6Vb6MIsT4a
gAdH4/OpAgMBAAECggEAAhgC0m5G7REpc6g8P1Mhl/ij8Stha3muSB8BrC6lrI1O
8Nvzcu9NEUfMXETsQ8AMtyjwdrbzPfutrYPHF2QkQ2L03vtwohqds3+2VHSumu/F
4RQ0XhNIsQA58D5f+Cn+PNfVa48jr0Z2XJZuWmjdtrJ1xsb25jZNpueviiNmMvoo
F6k3lM99hqTqjs9pbn48cEjES4wj+pUu4vC/axkTUNmxohBoDYl7iQd49pQ9Dml+
+tazaORKiEHJq61wDq8xN5qHSuvvAOLzGPfqGG+nn4HqU1QjtdFU6l8ecPESw813
jlEZ/gJNHSa5kjhqKTmGEOjVGEfe+NrCiHV2TUNVIQKBgQD6WBZo4UiSCLhPIf80
xRMGljM4pUIn04nLM80RVPVLzREeuirMR8SCtPRRI2ASnkjb+nlNwl+tOX9I/Cdy
SK2n2+KWtrpjrquPlCO1b6p40tub2FrUOY3ZQHuqlGMl702DrDFU2J1pYMVE41t/
j/rf2S11Rk1EWgc28bia6ziZhQKBgQDX4OtcF9KwBU0lh66ZGyYYEDbEbb95kXbA
ciNfbP2QcSYgh3m/Xy6Yj6QQX/UQZzc09X90cARuHK8wOY9cvyb9V4/mVlmM1QwO
89Hw+90edkSPEp4N5babDjyCm5N9i1PbkN4Imp4EC/63qX+sq5Rjc2XEZAWE/lOf
fdoHQHTY1QKBgAorJc3gyLfVzta4BMu57Yno8++rFsLTXtd4JS49CzGnBLkAytg9
WggNHZdmHnLjJwZ4aBD2gjhhC4CFbXzA4vzce5mvlmaSI7nTRJgMDxqVRgJQiW/x
XoeijONi35wc2kMs7VwK6GntWlXv/jlyObh589S9pEnQdlaO/vab81KZAoGAHVso
pk1XCTivVPsucwOOGpeZ2vxRnWZ6j5D13nQjxxCb7rB9jdiTrYta9B8YZDKk/z6j
JmJVN+QOrrAlHqef1bOijeAQLWaLTT06v1qApzPN/ua5N4qVWmCFOf2OAPSBYspA
Z0sfUc2Pxcn24rQyaZO3sw0m8v7iwD2M+I97VEECgYEA31dObcyvXLoOqawhpQud
ybxCzRazb/Mb5LpjGdW1J7zylXc9ptZOyg/auwN5jKnVyfQEbep64L1fl8ZblrrS
xutjXdhYCpGBzCAG/Z1cXXkFGPrBH96tIT7F5h/v7q1ipYLaqq8owXsy1RjCCFmt
qBvQsvgfTwU0NUfJv80iIkw=
-----END PRIVATE KEY-----`;

export default defineConfig({
  test: {
    // Reuse workerd test workers across files: @cloudflare/vitest-plugin inlines Vitest's
    // `fetchWarmModules` snapshot into a single WebSocket message, which exceeds workerd's
    // 1 MiB frame limit (close 1009) once the shared module graph grows past ~1 MiB.
    // Storage (DO SQLite, R2, KV) stays isolated per test via isolatedStorage (default true).
    isolate: false,
    // Workerd DO/R2 integration tests (e.g. multipart uploads, scan-budget, lease renewal)
    // routinely take 2-4s and can exceed Vitest's 5s default under parallel worker contention.
    testTimeout: 15_000,
  },
  plugins: [
    cloudflareTest({
      config: true,
      // Test the built Worker: the TanStack Start entry only resolves through the app's Vite build.
      main: "./.cloudflare/output/v1/workers/default/bundle/index.js",
      miniflare: {
        bindings: {
          SECRETS_KEY: "test-secrets-key",
          // Tests start with empty organizations; `test/org-templates.test.ts` turns the import on.
          IMPORT_TEMPLATES: "false",
          SESSION_SECRET: "test-session-secret",
          // Test-only origin key seed (32 bytes of 0x07), so `/.well-known/bouncer.json` publishes a key.
          BOUNCER_ORIGIN_SEED: "bqs_BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
          // Test-only RS256 key: workload identity tokens for customer-managed encryption keys (fake STS/KMS).
          WORKLOAD_IDENTITY_KEY: TEST_WORKLOAD_IDENTITY_KEY,
          // Stood in for by `test/fake-issuer.ts`.
          TRUSTED_ISSUERS: "https://d7.semistrict.com, http://localhost:8790",
        },
      },
    }),
  ],
});
