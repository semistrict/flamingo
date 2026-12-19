import type { BouncerAccessTokenClaims, BouncerIdTokenClaims } from "@bouncer/client";

/** Bouncer-native admin impersonation details derived from RFC 8693 `user.act` and `actor`. */
export interface FlamingoImpersonation {
  actorSub: string;
  actorName: string | null;
  /** True when the admin entered an organization as themselves (`act.sub === sub`). */
  selfOrgView: boolean;
  targetSub: string;
  targetUserId: string;
  targetName: string | null;
  bouncerOrgId: string | null;
  orgId: string;
  orgName: string | null;
  roles: string[];
}

export interface BouncerAppearancePalette {
  background?: string;
  card?: string;
  primary?: string;
  accent?: string;
  border?: string;
}

export interface BouncerAppearanceFonts {
  display?: string;
  sans?: string;
  mono?: string;
}

export interface BouncerAppearanceConfig {
  style?: "brutal" | "clean" | "flat";
  radius?: "none" | "sm" | "md" | "lg" | "full";
  colorScheme?: "auto" | "light" | "dark";
  backgroundStyle?: "solid" | "gradient" | "mesh";
  fonts?: BouncerAppearanceFonts;
  light?: BouncerAppearancePalette;
  dark?: BouncerAppearancePalette;
  iconUrl?: string;
  backgroundImageUrl?: string;
}

/** Claims shared by verified Bouncer ID tokens and `at+jwt` access tokens. */
export type BouncerClaims = BouncerIdTokenClaims | BouncerAccessTokenClaims;

/**
 * A Bouncer user as Flamingo sees them: deterministic Flamingo ids derived from Bouncer's
 * `(issuer, sub, org)`, and the roles they hold in that workspace. Built from a browser session
 * or a verified bearer token alike.
 */
export interface FlamingoSession {
  userId: string;
  orgId: string;
  issuer: string;
  /** The user's pairwise Bouncer `sub`: who management API calls act for (`actSub`). */
  bouncerSub: string;
  name: string | null;
  username: string | null;
  roles: string[];
  permissions: string[];
  /** The Bouncer organization (null in a personal workspace); `orgId` is Flamingo's own. */
  bouncerOrgId: string | null;
  orgName: string | null;
  /** Bouncer organization slug when supplied by claims or resolved from Bouncer, else null. */
  orgSlug?: string | null;
  /** Whether Bouncer made this user an admin of Flamingo itself (`app_role`, always false while impersonating). */
  appAdmin: boolean;
  /** Bouncer cookie session ID (pass in `X-Flamingo-Session-Id` on writes to guard cross-tab switches). */
  sessionId: string | null;
  /** Active Bouncer-native admin impersonation (`user.act`), or null for ordinary sessions. */
  impersonating: FlamingoImpersonation | null;
  /** True while this identity is an unclaimed temporary ("burner") account. */
  temporary: boolean;
  /** Unix timestamp (seconds) when an unclaimed temporary account expires, or null. */
  temporaryExpiresAt: number | null;
}

/** A request's browser session (if any) and the `Set-Cookie` values its response must carry. */
export interface BrowserSession {
  session: FlamingoSession | null;
  setCookie: string[];
  sessionMismatch: boolean;
  impersonationEnded: boolean;
}

export interface AgentTokenGrant {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  resource: string;
  token_endpoint: string;
}

export interface BouncerOrgItem {
  id: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
  roles: string[];
  status: string;
}

export interface BouncerOrgMemberItem {
  id: string;
  user_sub: string | null;
  status: string;
  role: string;
  roles: string[];
  created_at: number;
}

export interface BouncerOrgInvitationItem {
  id: string;
  invited_hint: string;
  role_slug: string;
  role_slugs: string[];
  state: string;
  accept_invitation_url?: string;
  expires_at: number;
  created_at: number;
}

export interface BouncerOrgCreateInput {
  name: string;
  slug?: string;
  domains?: string[];
  auto_join_domains?: boolean;
}

export interface BouncerOrgUpdateInput {
  name?: string;
  slug?: string;
  domains?: string[];
  auto_join_domains?: boolean;
}

export interface SuperadminBouncerOrgItem {
  id: string;
  flamingoOrgId: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
}

export interface SuperadminOrgMemberItem extends BouncerOrgMemberItem {
  flamingoUserId: string | null;
  displayName: string | null;
}

export interface TemporaryWorkspaceProvisionResult {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
  expiresAt: string;
  claimUrl: string;
  orgId: string;
  bouncerOrgId: string | null;
  temporary: true;
}
