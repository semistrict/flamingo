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
  /** Optional `workerd` external-service binding to a private-network CDP server (e.g. Chromium sidecar or host `agent-browser`). */
  BROWSER_CDP?: Fetcher;
  /** Optional external CDP endpoint (`http://...` or `ws://...`, e.g. `agent-browser get cdp-url` or Chromium sidecar) for `pages_preview` outside Cloudflare. */
  BROWSER_CDP_URL?: string;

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
  /** Optional override for `@bouncer/client` `privateApp` ("true" for internal HTTPS on 443 like *.ts.net; omit to auto-detect). */
  BOUNCER_PRIVATE_APP?: string;
  /** Set to "true" to permit plain HTTP off loopback (e.g. LAN http://10.0.0.5:8787) with Bouncer private apps. */
  BOUNCER_INSECURE_HTTP?: string;
  /** 32-byte FIPS 204 ML-DSA-65 origin key seed (`bqs_...`): Flamingo's identity to Bouncer, published in `/.well-known/bouncer.json`. */
  BOUNCER_ORIGIN_SEED?: string;
  SESSION_SECRET?: string;
  /** Master secret for `$secret` field values and OAuth tokens (each database derives its own key). */
  SECRETS_KEY?: string;

  /** Featured public templates: JSON `{ "<slug>": "<orgId>/<databaseId>" }` (docs buttons, template lists). */
  FEATURED_TEMPLATES?: string;
  /** Featured extensions catalog: JSON array of `{ slug, id, name, description, url, sha256? }` release tarballs. */
  FEATURED_EXTENSIONS?: string;
}
