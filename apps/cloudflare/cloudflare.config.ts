import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig((ctx) => {
  // Where this build runs. `cf previews deploy` builds a Preview (one per pull request, see
  // `.github/workflows/preview.yml`) in Vite's `production` mode, so only `isPreview` tells it apart.
  const target = ctx.isPreview ? "preview" : ctx.mode === "production" ? "production" : "local";
  return {
    worker: {
      name: "flamingo",
      compatibilityDate: "2026-12-04",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "./src/server.ts",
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
        BOUNCER_ORGS: bindings.text("true"),
        BOUNCER_WAITLIST: bindings.text("true"),
        FEATURED_TEMPLATES: bindings.text(
          JSON.stringify({ "agent-board": "tnt_12e7c31b6181311fe7b8/db_01M93RPM4ZJVW2Z4ZGCZ193TKF" }),
        ),
        FEATURED_EXTENSIONS: bindings.text(
          JSON.stringify([
            {
              slug: "comments",
              id: "comments",
              name: "Comments",
              description:
                "Live text highlights, diagram pins, one-level replies, any-emoji reactions, and @mentions.",
              url: "https://github.com/semistrict/flamingo/releases/download/ext-comments-v1.0.1/flamingo-ext-comments-v1.0.1.tar.gz",
              sha256: "8b526316118ebe5941e94ddca43c14d5ba61aea85cd1f6511dc11f89097eb10a",
              default: true,
            },
            {
              slug: "approvals",
              id: "approvals",
              name: "Approvals",
              description:
                "Live per-page sign-offs and change requests with cryptographically stamped signer identities.",
              url: "https://github.com/semistrict/flamingo/releases/download/ext-approvals-v1.0.0/flamingo-ext-approvals-v1.0.0.tar.gz",
              sha256: "33f2d20e2af213fbfebefad37061f459d97783f233c4f336da5d729c3eb4b495",
            },
          ]),
        ),
        SESSION_SECRET: bindings.secret(),
        SECRETS_KEY: bindings.secret(),
        // RS256 private key (PKCS#8 PEM) for workload identity tokens (customer-managed encryption keys).
        WORKLOAD_IDENTITY_KEY: bindings.secret(),
        // ML-DSA-65 origin key seed (`bqs_...`), published in `/.well-known/bouncer.json`.
        BOUNCER_ORIGIN_SEED: bindings.secret(),
        // Production's links use its canonical origin; every other deployment uses the origin it is
        // reached at (`resolveAppOrigin`). Org bootstrap without Bouncer (`/_admin/bootstrap`) is for
        // Previews, local development and end-to-end tests only.
        ...(target === "production"
          ? { PUBLIC_ORIGIN: bindings.text("https://flamingo.semistrict.com") }
          : { PLATFORM_ADMIN_SECRET: bindings.secret() }),
        // End-to-end tests only: the origin of the fake AWS STS/KMS the `aws-kms` key provider calls
        // instead of AWS (`src/aws-endpoint.ts`, which every other build mode compiles out).
        ...(ctx.mode === "e2e" ? { AWS_ENDPOINT_OVERRIDE: bindings.secret() } : {}),
        // An R2 bucket is shared by name: Previews keep their files out of production's bucket.
        ASSETS_BUCKET: bindings.r2({ name: target === "preview" ? "flamingo-assets-preview" : "flamingo-assets" }),
        BROWSER: bindings.browser(),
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
