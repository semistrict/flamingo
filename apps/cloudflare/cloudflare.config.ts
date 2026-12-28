import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig((ctx) => {
  // Where this build runs. `cf previews deploy` builds a Preview (one per pull request, see
  // `.github/workflows/preview.yml`) in Vite's `production` mode, so only `isPreview` tells it apart.
  const target = ctx.isPreview ? "preview" : ctx.mode === "production" ? "production" : "local";
  const trustedIssuers = {
    production: "https://d7.semistrict.com",
    preview: "",
    local: process.env.TRUSTED_ISSUERS ?? "",
  };
  return {
    worker: {
      name: "flamingo",
      compatibilityDate: "2026-12-04",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "./src/server.ts",
      // Publishing a site puts each of its files into object storage: up to `MAX_SITE_BUILD_FILES`, and
      // then some. The default is 10,000.
      limits: { subrequests: 50_000 },
      observability: {
        enabled: true,
        traces: { enabled: true },
      },
      // Previews are served at their own URLs (`pr-<n>-flamingo.<subdomain>.workers.dev`), never at
      // the production domain.
      ...(target === "preview" ? {} : { domains: ["flamingo.semistrict.com"] }),
      // A deploy with a domain turns `workers.dev` and Preview URLs off unless they are asked for:
      // keep Preview URLs on (production itself stays off `workers.dev`).
      previewUrls: true,
      env: {
        BOUNCER_ISSUER: bindings.text("https://bouncer.semistrict.com"),
        // Apps that vouch for their own users (docs/auth-and-sessions.md, "Trusted issuers"). End-to-end
        // tests start one of their own, at another address each run (`tests/e2e/src/support/fake-issuer.ts`).
        TRUSTED_ISSUERS: ctx.mode === "e2e" ? bindings.secret() : bindings.text(trustedIssuers[target]),
        // End-to-end tests that sign in to the Console do so with an OpenID Connect provider of their
        // own (`tests/e2e/src/support/fake-identity-provider.ts`).
        ...(ctx.mode === "e2e"
          ? {
              SIGN_IN_PROVIDER: bindings.secret(),
              OIDC_ISSUER: bindings.secret(),
              OIDC_CLIENT_ID: bindings.secret(),
            }
          : {}),
        BOUNCER_ORGS: bindings.text("true"),
        BOUNCER_WAITLIST: bindings.text("true"),
        // Server-side kill switch for hosted-site browser IndexedDB caches (`flamingo-site-cache`).
        // Bump to any new string to wipe stale caches on next page load, or `"off"` to disable.
        CLIENT_CACHE_VERSION: bindings.text(process.env.CLIENT_CACHE_VERSION ?? "2"),
        // End-to-end tests start with empty organizations; everywhere else they get the templates.
        ...(ctx.mode === "e2e" ? { IMPORT_TEMPLATES: bindings.text("false") } : {}),
        SESSION_SECRET: bindings.secret(),
        SECRETS_KEY: bindings.secret(),
        // ML-DSA-65 origin key seed (`bqs_...`), published in `/.well-known/bouncer.json`.
        BOUNCER_ORIGIN_SEED: bindings.secret(),
        // Production's links use its canonical origin; every other deployment uses the origin it is
        // reached at (`resolveAppOrigin`). Org bootstrap without Bouncer (`/_admin/bootstrap`) is for
        // Previews, local development and end-to-end tests only.
        ...(target === "production"
          ? {
              PUBLIC_ORIGIN: bindings.text("https://flamingo.semistrict.com"),
            }
          : { PLATFORM_ADMIN_SECRET: bindings.secret() }),
        // An R2 bucket is shared by name: Previews keep their files out of production's bucket.
        ASSETS_BUCKET: bindings.r2({ name: target === "preview" ? "flamingo-assets-preview" : "flamingo-assets" }),
        // What each version of a site consists of (`src/site-files/manifest.ts`). The first deploy
        // creates the namespace. Previews do without: their sites' Durable Objects are asked instead.
        ...(target === "preview" ? {} : { SITE_MANIFESTS: bindings.kv() }),
        BROWSER: bindings.browser(),
        // Runs `code_execute` code and each database's stored bindings (`flamingo:bindings`) in isolates of their own.
        LOADER: bindings.workerLoader(),
      },
      // The Durable Object namespaces are not bound here: code reaches them through `ctx.exports`
      // (`withDurableObjects` in `src/env.ts`), the only way a Preview gets namespaces of its own. A
      // binding by Worker name would reach production's objects, even from a Preview.
      exports: {
        // Deployment history: the org Durable Object class was first named `TenantDO`.
        TenantDO: exports.durableObject({ state: "renamed", renamedTo: "OrgDO" }),
        OrgDO: exports.durableObject({ storage: "sqlite" }),
        UserDO: exports.durableObject({ storage: "sqlite" }),
        MemberDO: exports.durableObject({ storage: "sqlite" }),
        DatabaseDO: exports.durableObject({ storage: "sqlite" }),
      },
    },
  };
});
