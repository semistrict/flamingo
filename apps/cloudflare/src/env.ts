import type { BrowserWorker } from "@cloudflare/puppeteer";
import type { OrgDO } from "./dos/org-do.ts";
import type { UserDO } from "./dos/user-do.ts";
import type { MemberDO } from "./dos/member-do.ts";
import type { DatabaseDO } from "./dos/database-do.ts";

/**
 * What the Worker's handlers and Durable Objects run with: the configured bindings
 * ({@link WorkerBindings}) plus the four Durable Object namespaces ({@link withDurableObjects}).
 */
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
  /** Dynamic Worker Loader: runs `code_execute` code and stored bindings (`flamingo:bindings`) in isolates of their own. */
  LOADER?: WorkerLoader;

  /** Optional canonical public origin (e.g. https://flamingo.semistrict.com) for Worker-signed asset URLs. */
  PUBLIC_ORIGIN?: string;
  /** Optional base host for org subdomains (e.g. flamingo.semistrict.com), enabling `https://<orgSlug>.<baseHost>/<appSlug>/`. */
  SITE_SUBDOMAIN_BASE?: string;
  /** Optional shared cookie domain for cross-subdomain browser sessions (e.g. flamingo.semistrict.com); defaults to `SITE_SUBDOMAIN_BASE` on HTTPS when valid. */
  SESSION_COOKIE_DOMAIN?: string;
  /** Optional inbound TCP hostname for SSH/rsync/scp sync (e.g. sync.flamingo.semistrict.com). */
  SYNC_SSH_HOST?: string;
  /** Optional inbound TCP port for SSH/rsync/scp sync (default 22). */
  SYNC_SSH_PORT?: string;

  // Optional platform bootstrap secret for creating orgs
  PLATFORM_ADMIN_SECRET?: string;

  // Bouncer OIDC Identity Provider (https://bouncer.semistrict.com)
  BOUNCER_ISSUER?: string;
  BOUNCER_ORGS?: string;
  /** Invite-only waitlist gate ("false" disables; defaults to enabled). */
  BOUNCER_WAITLIST?: string;
  /** Set to "false" to disable temporary ("burner") AI agent accounts in `/.well-known/bouncer.json`. */
  BOUNCER_TEMPORARY_ACCOUNTS?: string;
  /** Optional temporary account lifetime in seconds (300–86400; Bouncer default 3600). */
  BOUNCER_TEMPORARY_ACCOUNT_TTL_SEC?: string;
  /** Optional override for `@bouncer/client` `privateApp` ("true" for internal HTTPS on 443 like *.ts.net; omit to auto-detect). */
  BOUNCER_PRIVATE_APP?: string;
  /** Set to "true" to permit plain HTTP off loopback (e.g. LAN http://10.0.0.5:8787) with Bouncer private apps. */
  BOUNCER_INSECURE_HTTP?: string;
  /** 32-byte FIPS 204 ML-DSA-65 origin key seed (`bqs_...`): Flamingo's identity to Bouncer, published in `/.well-known/bouncer.json`. */
  BOUNCER_ORIGIN_SEED?: string;
  /** Seals browser sessions and the Worker-signed URLs every file is uploaded and downloaded through. */
  SESSION_SECRET?: string;
  /**
   * The deployment's master secret: derives each organization's key wrapping its databases' data
   * keys (used for R2 asset SSE-C encryption and `$secret` / OAuth / identity key sealing).
   */
  SECRETS_KEY?: string;
  /**
   * Optional RS256 PKCS#8 PEM private key used to sign short-lived OIDC workload identity tokens
   * and publish `/.well-known/openid-configuration` and `/.well-known/jwks.json` for keyless cloud
   * federation (e.g. AWS STS `AssumeRoleWithWebIdentity`).
   */
  WORKLOAD_IDENTITY_KEY?: string;

  /** Featured public templates: JSON `{ "<slug>": "<orgId>/<databaseId>" }` (docs buttons, template lists). */
  FEATURED_TEMPLATES?: string;
  /** Featured extensions catalog: JSON array of `{ slug, id, name, description, url, sha256? }` release tarballs. */
  FEATURED_EXTENSIONS?: string;
}

type DurableObjectNamespaceKey = "ORG_DO" | "USER_DO" | "MEMBER_DO" | "DATABASE_DO";

/** The bindings `cloudflare.config.ts` configures: the runtime's `env`, without the Durable Object namespaces. */
export type WorkerBindings = Omit<Env, DurableObjectNamespaceKey>;

/**
 * The Worker's {@link Env}: its bindings plus the Durable Object namespaces, taken from the Worker's
 * own exports (`ctx.exports`) rather than bound by Worker name. A namespace bound by name always
 * reaches that Worker's deployed objects; `ctx.exports` reaches the objects of the version that is
 * running, so a Preview gets namespaces of its own while production keeps the same ones.
 */
export function withDurableObjects(bindings: WorkerBindings, exports: Cloudflare.Exports): Env {
  return {
    ...bindings,
    ORG_DO: exports.OrgDO,
    USER_DO: exports.UserDO,
    MEMBER_DO: exports.MemberDO,
    DATABASE_DO: exports.DatabaseDO,
  };
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      /** Types `ctx.exports` (and `exports` from `cloudflare:workers`). */
      mainModule: typeof import("./server.ts");
      /** The exports `cloudflare.config.ts` declares as Durable Object classes. */
      durableNamespaces: "OrgDO" | "UserDO" | "MemberDO" | "DatabaseDO";
    }
    /** The type of `env` from `cloudflare:workers` (and `cloudflare:test`). */
    interface Env extends WorkerBindings {}
  }
}
