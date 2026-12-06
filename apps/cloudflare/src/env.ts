import type { BrowserWorker } from "@cloudflare/puppeteer";
import type { OrgDO } from "./dos/org-do.ts";
import type { UserDO } from "./dos/user-do.ts";
import type { MemberDO } from "./dos/member-do.ts";
import type { DatabaseDO } from "./dos/database-do.ts";

export interface Env {
  ORG_DO: DurableObjectNamespace<OrgDO>;
  USER_DO: DurableObjectNamespace<UserDO>;
  MEMBER_DO: DurableObjectNamespace<MemberDO>;
  DATABASE_DO: DurableObjectNamespace<DatabaseDO>;
  ASSETS_BUCKET: R2Bucket;
  /** Cloudflare Browser Rendering binding for `pages_preview` (headless Chromium). */
  BROWSER?: BrowserWorker;

  // Optional R2 S3 presigning credentials (declare with bindings.secret() in cloudflare.config.ts)
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  /** Optional canonical public origin (e.g. https://flamingo.semistrict.com) for Worker-signed asset URLs. */
  PUBLIC_ORIGIN?: string;

  // Optional platform bootstrap secret for creating orgs
  PLATFORM_ADMIN_SECRET?: string;

  // Bouncer OIDC Identity Provider (https://bouncer.semistrict.com)
  BOUNCER_ISSUER?: string;
  BOUNCER_ADMINS?: string;
  BOUNCER_ORGS?: string;
  /** 32-byte FIPS 204 ML-DSA-65 origin key seed (`bqs_...`): Flamingo's identity to Bouncer, published in `/.well-known/bouncer.json`. */
  BOUNCER_ORIGIN_SEED?: string;
  SESSION_SECRET?: string;
  /** Master secret for `$secret` field values and OAuth tokens (each database derives its own key). */
  SECRETS_KEY?: string;
  /**
   * RS256 private key (PKCS#8 PEM) Flamingo signs workload identity tokens with, published at
   * `/.well-known/jwks.json`: how it reaches an organization's own KMS key (customer-managed keys).
   */
  WORKLOAD_IDENTITY_KEY?: string;

  /** Featured public templates: JSON `{ "<slug>": "<orgId>/<databaseId>" }` (docs buttons, template lists). */
  FEATURED_TEMPLATES?: string;
  /** Featured extensions catalog: JSON array of `{ slug, id, name, description, url, sha256? }` release tarballs. */
  FEATURED_EXTENSIONS?: string;
}
