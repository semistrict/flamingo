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
  /** Dynamic Worker Loader: runs database tools (`flamingo:tools`) and `tools_run` code in isolates of their own. */
  LOADER?: WorkerLoader;

  /** Optional canonical public origin (e.g. https://flamingo.semistrict.com) for Worker-signed asset URLs. */
  PUBLIC_ORIGIN?: string;

  // Optional platform bootstrap secret for creating orgs
  PLATFORM_ADMIN_SECRET?: string;

  // Bouncer OIDC Identity Provider (https://bouncer.semistrict.com)
  BOUNCER_ISSUER?: string;
  BOUNCER_ORGS?: string;
  /** Invite-only waitlist gate ("false" disables; defaults to enabled). */
  BOUNCER_WAITLIST?: string;
  /** Optional override for `@bouncer/client` `privateApp` ("true" for internal HTTPS on 443 like *.ts.net; omit to auto-detect). */
  BOUNCER_PRIVATE_APP?: string;
  /** Set to "true" to permit plain HTTP off loopback (e.g. LAN http://10.0.0.5:8787) with Bouncer private apps. */
  BOUNCER_INSECURE_HTTP?: string;
  /** 32-byte FIPS 204 ML-DSA-65 origin key seed (`bqs_...`): Flamingo's identity to Bouncer, published in `/.well-known/bouncer.json`. */
  BOUNCER_ORIGIN_SEED?: string;
  /** Seals browser sessions and the Worker-signed URLs every file is uploaded and downloaded through. */
  SESSION_SECRET?: string;
  /**
   * The deployment's master secret: the platform key provider derives each organization's key
   * wrapping its databases' data keys from it (needed to create a database), and values sealed
   * before data keys existed were sealed with keys derived from it.
   */
  SECRETS_KEY?: string;
  /**
   * RS256 private key (PKCS#8 PEM) Flamingo signs workload identity tokens with, published at
   * `/.well-known/jwks.json`: how it reaches an organization's own KMS key (customer-managed keys).
   */
  WORKLOAD_IDENTITY_KEY?: string;
  /**
   * End-to-end tests only (declared for the `e2e` build mode, ignored by every other build): the
   * origin of the fake AWS STS and KMS the `aws-kms` key provider calls instead of AWS. See `aws-endpoint.ts`.
   */
  AWS_ENDPOINT_OVERRIDE?: string;

  /** Featured public templates: JSON `{ "<slug>": "<orgId>/<databaseId>" }` (docs buttons, template lists). */
  FEATURED_TEMPLATES?: string;
  /** Featured extensions catalog: JSON array of `{ slug, id, name, description, url, sha256? }` release tarballs. */
  FEATURED_EXTENSIONS?: string;
}
