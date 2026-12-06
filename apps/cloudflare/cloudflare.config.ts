import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig((ctx) => ({
  worker: {
    name: "flamingo",
    compatibilityDate: "2026-12-04",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./src/server.ts",
    observability: {
      enabled: true,
      traces: { enabled: true },
    },
    domains: ["flamingo.semistrict.com"],
    env: {
      BOUNCER_ISSUER: bindings.text("https://bouncer.semistrict.com"),
      BOUNCER_ORGS: bindings.text("true"),
      BOUNCER_ADMINS: bindings.text("ramon@echophase.com"),
      FEATURED_TEMPLATES: bindings.text(
        JSON.stringify({ "agent-board": "tnt_12e7c31b6181311fe7b8/db_01M93RPM4ZJVW2Z4ZGCZ193TKF" }),
      ),
      SESSION_SECRET: bindings.secret(),
      SECRETS_KEY: bindings.secret(),
      // ML-DSA-65 origin key seed (`bqs_...`), published in `/.well-known/bouncer.json`.
      BOUNCER_ORIGIN_SEED: bindings.secret(),
      // Org bootstrap without Bouncer, for local development and end-to-end tests only.
      ...(ctx.mode === "production"
        ? { PUBLIC_ORIGIN: bindings.text("https://flamingo.semistrict.com") }
        : { PLATFORM_ADMIN_SECRET: bindings.secret() }),
      ASSETS_BUCKET: bindings.r2({ name: "flamingo-assets" }),
      BROWSER: bindings.browser(),
      ORG_DO: bindings.durableObject({ worker: "flamingo", exportName: "OrgDO" }),
      USER_DO: bindings.durableObject({ worker: "flamingo", exportName: "UserDO" }),
      MEMBER_DO: bindings.durableObject({ worker: "flamingo", exportName: "MemberDO" }),
      DATABASE_DO: bindings.durableObject({ worker: "flamingo", exportName: "DatabaseDO" }),
    },
    exports: {
      TenantDO: exports.durableObject({ state: "renamed", renamedTo: "OrgDO" }),
      OrgDO: exports.durableObject({ storage: "sqlite" }),
      UserDO: exports.durableObject({ storage: "sqlite" }),
      MemberDO: exports.durableObject({ storage: "sqlite" }),
      DatabaseDO: exports.durableObject({ storage: "sqlite" }),
    },
  },
}));
