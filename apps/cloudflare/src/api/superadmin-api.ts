import { createId, doNames, FlamingoError, toFlamingoError, type OrgOverview } from "@flamingo/protocol";
import { timingSafeEqualStrings } from "@flamingo/core";
import type { Env } from "../env.ts";
import { bearerTokenFrom } from "../http.ts";
import { isBouncerAccessToken } from "../auth.ts";
import {
  createBouncerOrgAsApp,
  deleteBouncerOrgAsApp,
  getBouncerIssuerUrl,
  isBouncerAppAdmin,
  listAllBouncerOrgs,
  listBouncerOrgMembersAsApp,
  updateBouncerOrgAsApp,
  verifyBouncerAccessToken,
  verifyBouncerIdToken,
} from "../bouncer.ts";
import { getSignInProvider } from "../sign-in/index.ts";
import { requireApiSession, parseBouncerOrgCreateInput, parseBouncerOrgUpdateInput } from "./shared.ts";

function requireBouncerSuperadminCapability(env: Env): void {
  const provider = getSignInProvider(env);
  if (!provider.capabilities.manageOrgs) {
    throw new FlamingoError(
      "FORBIDDEN_SCOPE",
      `Bouncer superadmin organization management is not available when signing in with ${provider.name}.`,
    );
  }
}

const SUPERADMIN_BOUNCER_ORG_RE = /^\/v1\/superadmin\/bouncer\/orgs\/([^/]+)$/;
const SUPERADMIN_BOUNCER_ORG_MEMBERS_RE = /^\/v1\/superadmin\/bouncer\/orgs\/([^/]+)\/members$/;

export async function handleSuperadminRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  // Superadmin API: Bouncer superadmins (`app_role === "admin"`), across every organization.
  if (url.pathname === "/v1/superadmin/bouncer/orgs" && request.method === "GET") {
    await requireSuperadmin(request, env, url.origin);
    const orgs = await listAllBouncerOrgs(env, url.origin);
    return Response.json({ orgs }, { headers: { "Cache-Control": "no-store" } });
  }
  if (url.pathname === "/v1/superadmin/bouncer/orgs" && request.method === "POST") {
    await requireSuperadmin(request, env, url.origin);
    const input = parseBouncerOrgCreateInput(await request.json().catch(() => null));
    const organization = await createBouncerOrgAsApp(env, url.origin, input);
    return Response.json({ organization }, { status: 201, headers: { "Cache-Control": "no-store" } });
  }
  const superadminBouncerOrgMembersMatch = SUPERADMIN_BOUNCER_ORG_MEMBERS_RE.exec(url.pathname);
  if (superadminBouncerOrgMembersMatch && request.method === "GET") {
    await requireSuperadmin(request, env, url.origin);
    const orgId = decodeURIComponent(superadminBouncerOrgMembersMatch[1]!);
    const result = await listBouncerOrgMembersAsApp(env, url.origin, orgId);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }
  const superadminBouncerOrgMatch = SUPERADMIN_BOUNCER_ORG_RE.exec(url.pathname);
  if (superadminBouncerOrgMatch && request.method === "PATCH") {
    await requireSuperadmin(request, env, url.origin);
    const orgId = decodeURIComponent(superadminBouncerOrgMatch[1]!);
    const patch = parseBouncerOrgUpdateInput(await request.json().catch(() => null));
    const organization = await updateBouncerOrgAsApp(env, url.origin, orgId, patch);
    return Response.json({ organization }, { headers: { "Cache-Control": "no-store" } });
  }
  if (superadminBouncerOrgMatch && request.method === "DELETE") {
    await requireSuperadmin(request, env, url.origin);
    const orgId = decodeURIComponent(superadminBouncerOrgMatch[1]!);
    const deleted = await deleteBouncerOrgAsApp(env, url.origin, orgId);
    return Response.json(deleted, { headers: { "Cache-Control": "no-store" } });
  }
  const superadminSitesMatch = /^\/v1\/superadmin\/orgs\/([^/]+)\/sites$/.exec(url.pathname);
  const superadminSqlMatch = /^\/v1\/superadmin\/orgs\/([^/]+)\/sites\/([^/]+)\/sql$/.exec(url.pathname);
  if (url.pathname === "/v1/superadmin/me" && request.method === "GET") {
    const { userId } = await requireSuperadmin(request, env, url.origin);
    return Response.json(
      { superadmin: true, userId },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  if (url.pathname === "/v1/superadmin/sites" && request.method === "GET") {
    await requireSuperadmin(request, env, url.origin);
    const extraOrgIds = (url.searchParams.get("orgIds") ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    const bouncerOrgs = extraOrgIds.length > 0 && url.searchParams.get("onlyOrgIds") === "true"
      ? []
      : await listAllBouncerOrgs(env, url.origin);
    const seen = new Set<string>();
    const targets: Array<{ orgId: string; bouncerOrgId: string | null; name: string | null; slug: string | null }> = [];
    for (const org of bouncerOrgs) {
      if (seen.has(org.flamingoOrgId)) continue;
      seen.add(org.flamingoOrgId);
      targets.push({ orgId: org.flamingoOrgId, bouncerOrgId: org.id, name: org.name, slug: org.slug });
    }
    for (const orgId of extraOrgIds) {
      if (seen.has(orgId)) continue;
      seen.add(orgId);
      targets.push({ orgId, bouncerOrgId: null, name: null, slug: null });
    }
    const orgs: Array<{
      orgId: string;
      bouncerOrgId: string | null;
      name: string | null;
      slug: string | null;
      sites: OrgOverview["sites"];
      error?: string;
    }> = [];
    const sites: Array<
      OrgOverview["sites"][number] & { orgId: string; orgName: string | null; bouncerOrgId: string | null }
    > = [];
    for (let i = 0; i < targets.length; i += 10) {
      const chunk = targets.slice(i, i + 10);
      const settled = await Promise.all(
        chunk.map(async (target) => {
          try {
            const overview = (await env.ORG_DO.getByName(doNames.org(target.orgId)).getInternalOverview()) as OrgOverview;
            return { ...target, name: target.name ?? overview.name, sites: overview.sites };
          } catch (err) {
            const fe = toFlamingoError(err);
            if (fe.code === "NOT_FOUND") {
              return { ...target, sites: [] as OrgOverview["sites"] };
            }
            return { ...target, sites: [] as OrgOverview["sites"], error: fe.message };
          }
        }),
      );
      for (const entry of settled) {
        orgs.push(entry);
        for (const site of entry.sites) {
          sites.push({ ...site, orgId: entry.orgId, orgName: entry.name, bouncerOrgId: entry.bouncerOrgId });
        }
      }
    }
    return Response.json({ orgs, sites }, { headers: { "Cache-Control": "no-store" } });
  }
  if (superadminSitesMatch && request.method === "GET") {
    await requireSuperadmin(request, env, url.origin);
    const orgId = decodeURIComponent(superadminSitesMatch[1]!);
    const { sites } = (await env.ORG_DO.getByName(doNames.org(orgId)).getInternalOverview()) as OrgOverview;
    return Response.json({ orgId, sites }, { headers: { "Cache-Control": "no-store" } });
  }
  if (superadminSqlMatch && request.method === "POST") {
    await requireSuperadmin(request, env, url.origin);
    const orgId = decodeURIComponent(superadminSqlMatch[1]!);
    const siteId = decodeURIComponent(superadminSqlMatch[2]!);
    const body = (await request.json()) as { statements?: Array<{ sql?: unknown; params?: unknown }> };
    const statements = (body.statements ?? []).map((st, i) => {
      if (typeof st.sql !== "string" || !st.sql.trim() || (st.params !== undefined && !Array.isArray(st.params))) {
        throw new FlamingoError("INVALID_QUERY", `statements[${i}] needs a non-empty 'sql' string and optional 'params' array.`);
      }
      return { sql: st.sql, params: st.params as unknown[] | undefined };
    });
    if (statements.length === 0) {
      throw new FlamingoError("INVALID_QUERY", "Provide at least one statement in 'statements'.");
    }
    const result = await env.DATABASE_DO.getByName(doNames.site(orgId, siteId)).superadminExecSql(statements);
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  }
  return null;
}

export async function handleBootstrapRequest(request: Request, env: Env, url: URL): Promise<Response | null> {
  // Platform Admin Bootstrap (strictly gated on env.PLATFORM_ADMIN_SECRET)
  if (url.pathname === "/_admin/bootstrap" && request.method === "POST") {
    if (!env.PLATFORM_ADMIN_SECRET) {
      throw new FlamingoError("FORBIDDEN_SCOPE", "Platform bootstrap is disabled.");
    }
    const provided = request.headers.get("X-Flamingo-Platform-Secret") ?? "";
    if (!(await timingSafeEqualStrings(provided, env.PLATFORM_ADMIN_SECRET))) {
      throw new FlamingoError("UNAUTHENTICATED", "Invalid platform admin secret.");
    }
    const body = (await request.json()) as {
      orgName?: string;
      ownerName?: string;
      agentName?: string;
      agentScopes?: string[];
      opsLimit?: number;
    };
    const orgId = createId("org");
    const ownerUserId = createId("user");
    const ownerName = body.ownerName ?? "Owner";
    const ownerRoles = ["admin", "member"];
    const orgStub = env.ORG_DO.getByName(doNames.org(orgId));
    await orgStub.initOrg({
      orgId,
      name: body.orgName ?? "Flamingo Organization",
      opsLimit: body.opsLimit ?? 100_000,
    });
    const userStub = env.USER_DO.getByName(doNames.user(ownerUserId));
    await userStub.upsertUser({ userId: ownerUserId, displayName: ownerName });
    await userStub.linkOrg(orgId);
    const memberStub = env.MEMBER_DO.getByName(doNames.member(orgId, ownerUserId));
    await memberStub.upsertMember({
      orgId,
      principalId: ownerUserId,
      principalType: "user",
      roles: ownerRoles,
      siteGrants: ["*"],
    });
    // The owner acts by API key, perhaps without ever signing in, and is one of the organization's people.
    await orgStub.recordMember({ userId: ownerUserId, roles: ownerRoles, name: ownerName });
    const ownerKey = await orgStub.issueApiKey({
      principalId: ownerUserId,
      principalType: "user",
      scopes: ["*"],
    });
    const agent = await orgStub.registerAgent({
      name: body.agentName ?? "pi-agent",
      kind: "coding",
      scopes: body.agentScopes ?? ["*"],
      roles: ["admin", "agent"],
    });
    return Response.json(
      {
        orgId,
        ownerUserId,
        ownerApiKey: ownerKey.apiKey,
        agent,
      },
      { status: 201 },
    );
  }
  return null;
}

/**
 * Require a superadmin (a Bouncer app admin, see `isBouncerAppAdmin`), authenticated by a Bouncer user ID token or
 * access token (`Authorization: Bearer`, e.g. from the device-authorization grant) or by a Bouncer
 * browser session. Returns the caller's id.
 */
async function requireSuperadmin(request: Request, env: Env, origin: string): Promise<{ userId: string }> {
  requireBouncerSuperadminCapability(env);
  const bearer = bearerTokenFrom(request);
  if (bearer) {
    const claims = isBouncerAccessToken(bearer, getBouncerIssuerUrl(env))
      ? await verifyBouncerAccessToken(env, bearer, `${origin}/mcp`)
      : await verifyBouncerIdToken(env, bearer, origin);
    if (isBouncerAppAdmin(claims)) {
      return { userId: claims.sub };
    }
    throw new FlamingoError("FORBIDDEN_SCOPE", "The superadmin API is restricted to Flamingo superadmins.");
  }
  const session = await requireApiSession(request, env, "use the superadmin API (or send a Bouncer access token)");
  if (!session.appAdmin) {
    throw new FlamingoError("FORBIDDEN_SCOPE", "The superadmin API is restricted to Flamingo superadmins.");
  }
  return { userId: session.userId };
}
