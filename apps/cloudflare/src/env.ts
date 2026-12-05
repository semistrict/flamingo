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

  // Optional R2 S3 presigning credentials (declare with bindings.secret() in cloudflare.config.ts)
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;

  // Optional platform bootstrap secret for creating tenants
  PLATFORM_ADMIN_SECRET?: string;

  // Bouncer OIDC Identity Provider (https://bouncer.semistrict.com)
  BOUNCER_ISSUER?: string;
  BOUNCER_ADMINS?: string;
  BOUNCER_ORGS?: string;
  /** 32-byte FIPS 204 ML-DSA-65 origin key seed (`bqs_...`); its public key is published at `/.well-known/bouncer.json`. */
  BOUNCER_ORIGIN_SEED?: string;
  /** Optional explicit key ID (`kid`) for `BOUNCER_ORIGIN_SEED` (defaults to `pq_<sha256(pk).slice(0,12)>`). */
  BOUNCER_ORIGIN_KID?: string;
  /** Set to `"true"` to advertise `require_pq_app_auth: true` in `/.well-known/bouncer.json`. */
  BOUNCER_REQUIRE_PQ_APP_AUTH?: string;
  SESSION_SECRET?: string;
  /** Master secret for `$secret` field values and OAuth tokens (each database derives its own key). */
  SECRETS_KEY?: string;

  /** Featured public templates: JSON `{ "<slug>": "<orgId>/<databaseId>" }` (docs buttons, template lists). */
  FEATURED_TEMPLATES?: string;
}
