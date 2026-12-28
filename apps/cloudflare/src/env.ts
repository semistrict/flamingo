import type { BrowserWorker } from "@cloudflare/puppeteer";
import type { OrgThemeRecord, SiteAppDescriptor, SiteThemeMode } from "@flamingo/protocol";
import type { RpcSessionOptions } from "capnweb";
import type { BrowserSession } from "./bouncer/types.ts";
import type { OrgDO } from "./dos/org-do.ts";
import type { UserDO } from "./dos/user-do.ts";
import type { MemberDO } from "./dos/member-do.ts";
import type { DatabaseDO, ResolvedSitePage } from "./dos/database-do.ts";
import type { SandboxPageGrant } from "./sites/sandbox-token.ts";

/** A page of the site in a project's directory, with what is in its file. */
export interface LocalSitePage extends ResolvedSitePage {
  cacheControl: string;
  /** Changes whenever the file's content changes. */
  etag: string;
  /** The page is an app's: it has no file, and its HTML is written from this when it is served. */
  app?: SiteAppDescriptor;
  /** The file, as text. */
  body?: string;
  /** A file that is not text (e.g. PNG, ICO, WOFF2). */
  bodyBytes?: Uint8Array<ArrayBuffer>;
}

/**
 * In-memory runtime hooks attached exclusively by `@flamingo/emulator` (Node local emulator).
 * Never declared in `cloudflare.config.ts` and never configurable via environment variables,
 * so production and Preview Workers always see `env.EMULATOR === undefined`.
 */
export interface EmulatorHooks {
  /** Local browser session lookup (cookie or `<handle>.localhost` host) without Bouncer. */
  readSession(request: Request): Promise<BrowserSession>;
  /** Handle emulator-only control routes (`/_emulator/*`, `/__flamingo/emulator-bar.js`). */
  handleRequest?(request: Request, url: URL): Promise<Response | null>;
  /** Handle Cap'n Web `/rpc` in Node without Cloudflare's `newWorkersRpcResponse`. */
  handleRpc?(request: Request, mainTarget: unknown, options: RpcSessionOptions): Promise<Response>;
  /** Optional script URL injected into the site shell for the local multi-user switcher bar. */
  shellBarScriptUrl?: string;
  /** Resolve a hosted site file directly from a local project directory on disk (zero DB/Git upload on save). */
  resolveLocalSitePage?(input: {
    orgId: string;
    siteId: string;
    route: string;
    viewerIsOwner: boolean;
  }): Promise<LocalSitePage | null>;
  /** True when proxying sandbox requests to a local upstream dev server (e.g. Vite HMR). */
  upstreamConfigured?: boolean;
  /** Serve `/sandbox/<token>/*` from the upstream dev server while preserving Flamingo's sandbox contract. */
  serveUpstreamSandbox?(input: {
    request: Request;
    sandbox: SandboxPageGrant;
    token: string;
    route: string;
    search: string;
    themeRecord: OrgThemeRecord | null;
    themeMode: SiteThemeMode;
    injectPageBridge: boolean;
    injectHtml: (html: string, themeMarkup: string) => string;
  }): Promise<Response>;
}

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
  /** Where the manifests of sites' versions are near every visitor (`site-files/manifest.ts`). Without it, sites' Durable Objects are asked. */
  SITE_MANIFESTS?: KVNamespace;
  /** Cloudflare Browser Rendering binding for `site_preview` (headless Chromium). */
  BROWSER?: BrowserWorker;
  /** Optional `workerd` external-service binding to a private-network CDP server (e.g. Chromium sidecar or host `agent-browser`). */
  BROWSER_CDP?: Fetcher;
  /** Optional external CDP endpoint (`http://...` or `ws://...`, e.g. `agent-browser get cdp-url` or Chromium sidecar) for `site_preview` outside Cloudflare. */
  BROWSER_CDP_URL?: string;
  /** Dynamic Worker Loader: runs `code_execute` code and stored bindings (`flamingo:bindings`) in isolates of their own. */
  LOADER?: WorkerLoader;

  /** Optional canonical public origin (e.g. https://flamingo.semistrict.com) for Worker-signed asset URLs. */
  PUBLIC_ORIGIN?: string;
  /** Optional base host for org subdomains (e.g. flamingo.semistrict.com), enabling `https://<orgSlug>.<baseHost>/<appSlug>/`. */
  SITE_SUBDOMAIN_BASE?: string;
  /** Optional shared cookie domain for cross-subdomain browser sessions (e.g. flamingo.semistrict.com); defaults to `SITE_SUBDOMAIN_BASE` on HTTPS when valid. */
  SESSION_COOKIE_DOMAIN?: string;

  /** Set to "false" to keep the templates Flamingo ships (`templates/`) out of organizations (see `dos/org-templates.ts`). */
  IMPORT_TEMPLATES?: string;
  /**
   * Server-side kill switch for hosted-site browser IndexedDB caches (`flamingo-site-cache`).
   * Bump to any new non-empty token to wipe all browsers' cached live-query/comment snapshots on
   * their next page load, or set to `"off"` / `"disabled"` to wipe and disable browser caching.
   */
  CLIENT_CACHE_VERSION?: string;

  // Optional platform bootstrap secret for creating orgs
  PLATFORM_ADMIN_SECRET?: string;

  // Sign-in provider selection ("bouncer" | "oidc" | "none"; auto-detected when omitted)
  SIGN_IN_PROVIDER?: string;

  // Generic OIDC Identity Provider (used when SIGN_IN_PROVIDER=oidc or OIDC_ISSUER is set without Bouncer)
  /** Display name shown in the Console and sign-in buttons (e.g. "LangSmith"). */
  OIDC_NAME?: string;
  /** OIDC issuer URL (e.g. "https://idp.example.com"). */
  OIDC_ISSUER?: string;
  /** OAuth 2.1 / OIDC client ID for browser sign-in (authorization code + PKCE). */
  OIDC_CLIENT_ID?: string;
  /** Optional OAuth client secret for confidential browser clients (omit for public PKCE clients). */
  OIDC_CLIENT_SECRET?: string;
  /** Optional scopes requested during browser sign-in (default: "openid profile email offline_access"). */
  OIDC_SCOPES?: string;
  /** Optional comma-separated allowlist of provider organization IDs. */
  OIDC_ALLOWED_ORGS?: string;
  /** Comma-separated client IDs whose /mcp access tokens are accepted, or "*" for any client from the issuer. */
  OIDC_MCP_CLIENT_IDS?: string;
  /** Pre-registered OAuth client ID published as `flamingo_client_id` for `flamingo login`. */
  OIDC_CLI_CLIENT_ID?: string;
  /** Optional space- or comma-separated scopes published as `scopes_supported` in protected resource metadata. */
  OIDC_MCP_SCOPES?: string;
  /** Optional JSON mapping claim names per token type: `{"idToken":{...},"accessToken":{...}}`. */
  OIDC_CLAIMS?: string;
  /** Optional comma-separated default roles granted to signed-in org members when the token omits a roles claim. */
  OIDC_DEFAULT_ROLES?: string;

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
  /**
   * Comma-separated origins trusted to vouch for their own users (`src/trusted-issuers/`), e.g.
   * `https://d7.semistrict.com`; `http://localhost:<port>` for local development.
   */
  TRUSTED_ISSUERS?: string;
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

  /** In-memory local emulator hooks (only attached by `@flamingo/emulator` in Node; always undefined on Cloudflare). */
  EMULATOR?: EmulatorHooks;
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
