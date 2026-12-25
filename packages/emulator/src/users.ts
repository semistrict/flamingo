import { createHmac, timingSafeEqual } from "node:crypto";
import {
  createId,
  doNames,
  FLAMINGO_ADMIN_SCOPES,
  FLAMINGO_MCP_SCOPES,
  FlamingoError,
  type AuthContext,
  type ProjectDevUserSpec,
} from "@flamingo/protocol";
import type { EmulatorFlamingoSession, EmulatorWorkerEnv } from "./runtime/load-worker.ts";
import {
  savePersistedState,
  type EmulatorPersistedState,
  type PersistedEmulatedUser,
  type PersistedOrgRecord,
} from "./state.ts";

/**
 * Multi-user identity & session manager for `@flamingo/emulator`.
 *
 * Provisions real Flamingo identities inside `OrgDO`, `UserDO`, `MemberDO`, and `DatabaseDO`
 * so Security Rules, LiveQuery fan-out, comments, presence, and org isolation run the exact
 * production code paths — without requiring Bouncer.
 */

export const EMULATOR_SESSION_COOKIE = "flg_emulator_session";
export const SIGNED_OUT_HANDLE = "__none__";
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export const BUILTIN_DEV_USERS: readonly ProjectDevUserSpec[] = [
  {
    handle: "owner",
    name: "Local Owner",
    email: "owner@local.flamingo",
    orgRoles: ["admin", "member"],
    siteRoles: ["owner"],
  },
  {
    handle: "member",
    name: "Local Member",
    email: "member@local.flamingo",
    orgRoles: ["member"],
    siteRoles: [],
  },
  {
    handle: "viewer",
    name: "Local Viewer",
    email: "viewer@local.flamingo",
    orgRoles: ["member"],
    siteRoles: ["viewer"],
  },
];

function parseCookies(request: Request): Record<string, string> {
  const raw = request.headers.get("Cookie");
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function signCookieValue(secret: string, value: string): string {
  const sig = createHmac("sha256", secret).update(`emulator-session:${value}`).digest("base64url");
  return `${value}.${sig}`;
}

function verifyCookieValue(secret: string, signed: string): string | null {
  const dot = signed.lastIndexOf(".");
  if (dot <= 0) return null;
  const value = signed.slice(0, dot);
  const sig = signed.slice(dot + 1);
  const expected = createHmac("sha256", secret).update(`emulator-session:${value}`).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return value;
}

function normalizeHandle(raw: string): string {
  const handle = raw.trim().toLowerCase();
  if (!HANDLE_RE.test(handle)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Invalid emulated user handle '${raw}'. Use 1-32 lowercase letters, digits, or hyphens.`,
    );
  }
  return handle;
}

function normalizeRoleList(roles: readonly string[] | undefined, fallback: string[]): string[] {
  if (!roles) return [...fallback];
  const unique = [...new Set(roles.map((r) => r.trim().toLowerCase()).filter(Boolean))];
  return unique;
}

function permissionsForOrgRoles(orgRoles: readonly string[]): string[] {
  if (orgRoles.includes("admin")) {
    return [...FLAMINGO_MCP_SCOPES, ...FLAMINGO_ADMIN_SCOPES, "connections:manage"];
  }
  return [...FLAMINGO_MCP_SCOPES, "connections:manage"];
}

function scopesForOrgRoles(orgRoles: readonly string[]): string[] {
  return orgRoles.includes("admin") ? ["*"] : [...FLAMINGO_MCP_SCOPES, "connections:manage"];
}

export interface EmulatedUserSummary {
  handle: string;
  userId: string;
  orgKey: string;
  orgId: string;
  name: string;
  email: string;
  orgRoles: string[];
  siteRoles: string[];
  builtin: boolean;
}

export class EmulatedUserStore {
  private readonly dataDir: string;
  private readonly state: EmulatorPersistedState;
  private readonly env: EmulatorWorkerEnv;
  private readonly defaultSignedOut: boolean;

  constructor(
    dataDir: string,
    state: EmulatorPersistedState,
    env: EmulatorWorkerEnv,
    defaultSignedOut = false,
  ) {
    this.dataDir = dataDir;
    this.state = state;
    this.env = env;
    this.defaultSignedOut = defaultSignedOut;
  }

  get defaultOrg(): PersistedOrgRecord {
    return this.state.orgs[this.state.defaultOrgKey]!;
  }

  get defaultSiteId(): string {
    if (!this.state.defaultSiteId) {
      throw new FlamingoError("INTERNAL_ERROR", "Emulator default site has not been initialized.");
    }
    return this.state.defaultSiteId;
  }

  /** Ensure an organization exists in `state.orgs` and `OrgDO`. */
  async ensureOrg(orgKey: string, name?: string): Promise<PersistedOrgRecord> {
    const existing = this.state.orgs[orgKey];
    if (existing) {
      // Ensure OrgDO SQLite state is initialized even if resuming.
      const orgStub = this.env.ORG_DO.getByName(doNames.org(existing.orgId));
      await (orgStub.initOrg as (input: unknown) => Promise<unknown>)({
        orgId: existing.orgId,
        name: existing.name,
        slug: existing.slug,
        opsLimit: 10_000_000,
      });
      return existing;
    }

    const orgId = createId("org");
    const slug = orgKey === "main" ? "local" : `local-${orgKey.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    const orgName = name ?? (orgKey === "main" ? "Local Emulator Org" : `Local Org (${orgKey})`);
    const orgStub = this.env.ORG_DO.getByName(doNames.org(orgId));
    await (orgStub.initOrg as (input: unknown) => Promise<unknown>)({
      orgId,
      name: orgName,
      slug,
      opsLimit: 10_000_000,
    });

    const record: PersistedOrgRecord = { orgKey, orgId, name: orgName, slug };
    this.state.orgs[orgKey] = record;
    savePersistedState(this.dataDir, this.state);
    return record;
  }

  /** Build a trusted owner `AuthContext` for provisioning database roles & resources. */
  ownerAuthContext(): AuthContext {
    const owner = this.state.users.owner;
    if (!owner) {
      throw new FlamingoError("INTERNAL_ERROR", "Built-in 'owner' user has not been provisioned yet.");
    }
    return {
      orgId: owner.orgId,
      uid: owner.userId,
      principalType: "user",
      issuer: "flamingo-emulator",
      scopes: ["*"],
      member: {
        id: `mem_${owner.userId}`,
        roles: [...owner.orgRoles],
        siteGrants: ["*"],
      },
      siteRoles: ["owner"],
      agent: null,
      session: null,
      claims: { name: owner.name, email: owner.email, preferred_username: owner.handle },
    };
  }

  /** Ensure the default project site exists inside the primary org. */
  async ensureDefaultSite(name?: string): Promise<string> {
    const org = this.defaultOrg;
    if (this.state.defaultSiteId) {
      return this.state.defaultSiteId;
    }
    const siteName = name?.trim() || this.state.defaultSiteName || "local-app";
    const owner = this.state.users.owner;
    if (!owner) {
      throw new FlamingoError("INTERNAL_ERROR", "Provision 'owner' before creating the default site.");
    }
    const orgStub = this.env.ORG_DO.getByName(doNames.org(org.orgId));
    const created = (await (orgStub.createDatabase as (input: unknown) => Promise<{ id: string }>)({
      name: siteName,
      ownerId: owner.userId,
    })) as { id: string };
    this.state.defaultSiteId = created.id;
    this.state.defaultSiteName = siteName;
    savePersistedState(this.dataDir, this.state);
    return created.id;
  }

  /** Provision or update an emulated user in `OrgDO`, `UserDO`, `MemberDO`, and (if in main org) `DatabaseDO`. */
  async upsertUser(
    spec: ProjectDevUserSpec & { builtin?: boolean },
    options?: { applySiteRoles?: boolean },
  ): Promise<PersistedEmulatedUser> {
    const handle = normalizeHandle(spec.handle);
    const orgKey = spec.org?.trim() || this.state.defaultOrgKey;
    const org = await this.ensureOrg(orgKey);
    const orgRoles = normalizeRoleList(spec.orgRoles, ["member"]);
    const siteRoles = normalizeRoleList(spec.siteRoles, []);
    const existing = this.state.users[handle];
    const userId = existing && existing.orgId === org.orgId ? existing.userId : createId("user");
    const email = spec.email?.trim() || `${handle}@local.flamingo`;

    const userStub = this.env.USER_DO.getByName(doNames.user(userId));
    await (userStub.upsertUser as (input: unknown) => Promise<unknown>)({
      userId,
      displayName: spec.name.trim(),
      email,
    });
    await (userStub.linkOrg as (o: string) => Promise<unknown>)(org.orgId);

    const memberStub = this.env.MEMBER_DO.getByName(doNames.member(org.orgId, userId));
    await (memberStub.upsertMember as (input: unknown) => Promise<unknown>)({
      orgId: org.orgId,
      principalId: userId,
      principalType: "user",
      roles: orgRoles.length > 0 ? orgRoles : ["member"],
      siteGrants: ["*"],
    });

    const orgStub = this.env.ORG_DO.getByName(doNames.org(org.orgId));
    await (orgStub.recordMember as (input: unknown) => Promise<void>)({
      userId,
      roles: orgRoles.length > 0 ? orgRoles : ["member"],
      name: spec.name,
    });
    const scopes = scopesForOrgRoles(orgRoles);
    const roleChanged =
      !existing ||
      existing.orgId !== org.orgId ||
      JSON.stringify(existing.orgRoles) !== JSON.stringify(orgRoles);

    let apiKey = existing?.apiKey;
    let oauthToken = existing?.oauthToken;

    if (!apiKey || roleChanged) {
      const issuedKey = (await (orgStub.issueApiKey as (input: unknown) => Promise<{ apiKey: string }>)({
        principalId: userId,
        principalType: "user",
        scopes,
      })) as { apiKey: string };
      apiKey = issuedKey.apiKey;
    }

    if (!oauthToken || roleChanged) {
      const issuedOAuth = (await (
        orgStub.issueUserOAuthToken as (input: unknown) => Promise<{ access_token: string }>
      )({
        userId,
        scopes,
        ttlSeconds: 365 * 24 * 60 * 60,
      })) as { access_token: string };
      oauthToken = issuedOAuth.access_token;
    }

    const record: PersistedEmulatedUser = {
      handle,
      userId,
      orgKey,
      orgId: org.orgId,
      name: spec.name.trim(),
      email,
      orgRoles: orgRoles.length > 0 ? orgRoles : ["member"],
      siteRoles,
      apiKey,
      oauthToken,
      ...(spec.builtin || existing?.builtin ? { builtin: true } : {}),
    };
    this.state.users[handle] = record;
    savePersistedState(this.dataDir, this.state);

    if (options?.applySiteRoles !== false && this.state.defaultSiteId && org.orgId === this.defaultOrg.orgId) {
      await this.syncUserSiteRoles(record, this.state.defaultSiteId);
    }

    return record;
  }

  /** Apply a user's `siteRoles` to a specific site inside the same org. */
  async syncUserSiteRoles(user: PersistedEmulatedUser, siteId: string): Promise<void> {
    if (user.orgId !== this.defaultOrg.orgId) return;
    const dbStub = this.env.DATABASE_DO.getByName(doNames.site(user.orgId, siteId));
    await (dbStub.setPrincipalRoles as (auth: AuthContext, pid: string, roles: string[]) => Promise<unknown>)(
      this.ownerAuthContext(),
      user.userId,
      user.siteRoles,
    );
  }

  /** Update an existing user's orgRoles and/or siteRoles live. */
  async updateUserRoles(
    handle: string,
    patch: { orgRoles?: string[]; siteRoles?: string[]; name?: string; email?: string },
    siteId?: string,
  ): Promise<PersistedEmulatedUser> {
    const key = normalizeHandle(handle);
    const existing = this.state.users[key];
    if (!existing) {
      throw new FlamingoError("NOT_FOUND", `Emulated user '${handle}' does not exist.`);
    }
    const updated = await this.upsertUser(
      {
        handle: existing.handle,
        name: patch.name ?? existing.name,
        email: patch.email ?? existing.email,
        orgRoles: patch.orgRoles ?? existing.orgRoles,
        siteRoles: patch.siteRoles ?? existing.siteRoles,
        org: existing.orgKey,
        builtin: existing.builtin,
      },
      { applySiteRoles: false },
    );
    const targetSite = siteId ?? this.state.defaultSiteId;
    if (targetSite && updated.orgId === this.defaultOrg.orgId) {
      await this.syncUserSiteRoles(updated, targetSite);
    }
    return updated;
  }

  /** Remove a non-builtin emulated user. */
  async deleteUser(handle: string): Promise<{ deleted: true; handle: string }> {
    const key = normalizeHandle(handle);
    const existing = this.state.users[key];
    if (!existing) {
      throw new FlamingoError("NOT_FOUND", `Emulated user '${handle}' does not exist.`);
    }
    if (existing.handle === "owner") {
      throw new FlamingoError("INVALID_QUERY", "Cannot delete the built-in 'owner' user.");
    }
    if (this.state.defaultSiteId && existing.orgId === this.defaultOrg.orgId) {
      const dbStub = this.env.DATABASE_DO.getByName(doNames.site(existing.orgId, this.state.defaultSiteId));
      await (dbStub.setPrincipalRoles as (auth: AuthContext, pid: string, roles: string[]) => Promise<unknown>)(
        this.ownerAuthContext(),
        existing.userId,
        [],
      ).catch(() => {});
    }
    delete this.state.users[key];
    savePersistedState(this.dataDir, this.state);
    return { deleted: true, handle: key };
  }

  getUser(handle: string): PersistedEmulatedUser | null {
    const key = handle.trim().toLowerCase();
    return this.state.users[key] ?? null;
  }

  listUsers(): PersistedEmulatedUser[] {
    return Object.values(this.state.users).sort((a, b) => {
      if (a.handle === "owner") return -1;
      if (b.handle === "owner") return 1;
      return a.handle.localeCompare(b.handle);
    });
  }

  summarize(user: PersistedEmulatedUser): EmulatedUserSummary {
    return {
      handle: user.handle,
      userId: user.userId,
      orgKey: user.orgKey,
      orgId: user.orgId,
      name: user.name,
      email: user.email,
      orgRoles: [...user.orgRoles],
      siteRoles: [...user.siteRoles],
      builtin: Boolean(user.builtin),
    };
  }

  makeSessionCookieHeader(handle: string): string {
    const signed = signCookieValue(this.state.secrets.sessionSecret, handle);
    return `${EMULATOR_SESSION_COOKIE}=${encodeURIComponent(signed)}`;
  }

  makeSetCookieHeader(handle: string): string {
    return `${this.makeSessionCookieHeader(handle)}; Path=/; HttpOnly; SameSite=Lax`;
  }

  /**
   * Resolve the browser session for an incoming HTTP/WS request:
   * 1. Subdomain persona (`http://<handle>.localhost:<port>`) — isolated cookies & IndexedDB per tab!
   * 2. Signed `flg_emulator_session` cookie (supports explicit sign-out via `__none__`).
   * 3. Default to `owner` (unless `defaultSignedOut` was requested).
   */
  resolveRequestUser(request: Request): { user: PersistedEmulatedUser | null; via: "subdomain" | "cookie" | "default" | "signed-out" } {
    try {
      const host = new URL(request.url).hostname.toLowerCase();
      if (host.endsWith(".localhost")) {
        const sub = host.slice(0, -".localhost".length);
        if (sub && !sub.includes(".")) {
          const matched = this.state.users[sub];
          if (matched) return { user: matched, via: "subdomain" };
        }
      }
    } catch {
      // Ignore malformed request URLs.
    }

    const cookies = parseCookies(request);
    const rawCookie = cookies[EMULATOR_SESSION_COOKIE];
    if (rawCookie) {
      const handle = verifyCookieValue(this.state.secrets.sessionSecret, rawCookie);
      if (handle === SIGNED_OUT_HANDLE) {
        return { user: null, via: "signed-out" };
      }
      if (handle && this.state.users[handle]) {
        return { user: this.state.users[handle]!, via: "cookie" };
      }
    }

    if (this.defaultSignedOut) {
      return { user: null, via: "signed-out" };
    }
    // Non-browser WebSocket upgrades (no cookie, no subdomain, no Origin header — e.g. Node
    // `@flamingo/client` connecting to `/realtime` to send `{ op: "auth", token }`) must not
    // silently default to `owner`, or re-authenticating as another user would clear subscriptions.
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket" && !request.headers.get("Origin")) {
      return { user: null, via: "signed-out" };
    }
    return { user: this.state.users.owner ?? null, via: "default" };
  }

  toFlamingoSession(user: PersistedEmulatedUser): EmulatorFlamingoSession {
    const org = this.state.orgs[user.orgKey];
    return {
      userId: user.userId,
      orgId: user.orgId,
      issuer: "flamingo-emulator",
      bouncerSub: `emu_${user.handle}`,
      name: user.name,
      username: user.handle,
      roles: [...user.orgRoles],
      permissions: permissionsForOrgRoles(user.orgRoles),
      bouncerOrgId: null,
      orgName: org?.name ?? "Local Emulator Org",
      orgSlug: org?.slug ?? "local",
      appAdmin: user.orgRoles.includes("admin"),
      sessionId: `emu_ses_${user.handle}`,
      impersonating: null,
      temporary: false,
      temporaryExpiresAt: null,
    };
  }

  async readBrowserSession(request: Request): Promise<{
    session: EmulatorFlamingoSession | null;
    setCookie: string[];
    sessionMismatch: boolean;
    impersonationEnded: boolean;
  }> {
    const { user } = this.resolveRequestUser(request);
    return {
      session: user ? this.toFlamingoSession(user) : null,
      setCookie: [],
      sessionMismatch: false,
      impersonationEnded: false,
    };
  }
}
