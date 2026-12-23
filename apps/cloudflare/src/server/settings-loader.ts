import {
  doNames,
  resolveOrgTheme,
  type AuthContext,
  type OrgThemeRecord,
  type ResolvedOrgTheme,
  type Team,
} from "@flamingo/protocol";
import {
  resolveOrgMembersForSession,
  type ResolvedOrgMember,
} from "../api/console-teams-api.ts";
import {
  listBouncerClients,
  listBouncerOrgInvitations,
  listBouncerOrgMembers,
  listBouncerOrgs,
  type BouncerOrgInvitationItem,
  type BouncerOrgItem,
  type BouncerOrgMemberItem,
  type FlamingoSession,
} from "../bouncer.ts";
import {
  settingsSectionLoaderPlan,
  type SettingsSection,
} from "../components/console-ux-helpers.ts";
import type { Env } from "../env.ts";
import { getSignInProvider } from "../sign-in/index.ts";

export type ConsoleSettingsSection = SettingsSection | "teams";

export interface ConsoleBouncerClient {
  client_id: string;
  client_name: string;
  client_type: "public" | "confidential";
  org_id?: string | null;
  scopes: string[];
  scope: string;
  agent_name?: string | null;
  agent_kind?: string | null;
}

export interface SettingsSectionState {
  section: ConsoleSettingsSection;
  bouncerClients: ConsoleBouncerClient[];
  bouncerClientsError?: string;
  bouncerOrgs: BouncerOrgItem[];
  orgMembers: BouncerOrgMemberItem[];
  orgInvitations: BouncerOrgInvitationItem[];
  orgTheme: ResolvedOrgTheme | null;
  teams: Team[];
  resolvedMembers: ResolvedOrgMember[];
  isGuest?: boolean;
}

export function emptySettingsSectionState(section: ConsoleSettingsSection): SettingsSectionState {
  return {
    section,
    bouncerClients: [],
    bouncerOrgs: [],
    orgMembers: [],
    orgInvitations: [],
    orgTheme: null,
    teams: [],
    resolvedMembers: [],
  };
}

/**
 * Load one route-scoped Settings section with `resolveAuth` overlapped against read-only
 * `OrgDO` and Bouncer management reads in a single `Promise.all`.
 *
 * Security:
 * - Short-circuits known guest sessions (`session.roles.includes("guest")`) with 0 RPCs.
 * - Fails closed if `resolveAuth` resolves `auth.isGuest === true` (discarding all prefetched data).
 */
export async function loadSettingsSectionState(input: {
  request: Request;
  env: Env;
  url: URL;
  session: FlamingoSession | null;
  section: ConsoleSettingsSection;
  resolveAuth: (request: Request, env: Env, session: FlamingoSession) => Promise<AuthContext>;
}): Promise<SettingsSectionState> {
  const { request, env, url, session, section, resolveAuth } = input;

  if (section === "teams") {
    if (!session) return emptySettingsSectionState(section);
    if (session.roles.includes("guest")) {
      return { ...emptySettingsSectionState(section), isGuest: true };
    }
    const orgStub = env.ORG_DO.getByName(doNames.org(session.orgId));
    const [auth, teams, resolvedMembers] = await Promise.all([
      resolveAuth(request, env, session),
      orgStub.listTeams(),
      resolveOrgMembersForSession(env, url.origin, session),
    ]);
    if (auth.isGuest) {
      return { ...emptySettingsSectionState(section), isGuest: true };
    }
    return {
      ...emptySettingsSectionState(section),
      teams,
      resolvedMembers,
    };
  }

  const plan = settingsSectionLoaderPlan(section);

  if (
    !plan.fetchBouncerOrgs &&
    !plan.fetchOrgMembers &&
    !plan.fetchOrgInvitations &&
    !plan.fetchBouncerClients &&
    !plan.fetchOrgTheme
  ) {
    return emptySettingsSectionState(section);
  }

  if (!session) return emptySettingsSectionState(section);
  if (session.roles.includes("guest")) {
    return { ...emptySettingsSectionState(section), isGuest: true };
  }

  const { capabilities } = getSignInProvider(env);
  const orgStub = env.ORG_DO.getByName(doNames.org(session.orgId));
  const [auth, rawOrgTheme, bouncerClientsRes, bouncerOrgsRes, orgMembersRes, orgInvitesRes] =
    await Promise.all([
      resolveAuth(request, env, session),
      plan.fetchOrgTheme
        ? (orgStub.getOrgTheme() as Promise<OrgThemeRecord | null>)
        : Promise.resolve(null),
      plan.fetchBouncerClients && capabilities.manageClients
        ? listBouncerClients(env, url.origin, session)
        : Promise.resolve(null),
      plan.fetchBouncerOrgs && capabilities.manageOrgs
        ? listBouncerOrgs(env, url.origin, session)
        : Promise.resolve(null),
      plan.fetchOrgMembers && capabilities.manageOrgs
        ? listBouncerOrgMembers(env, url.origin, session)
        : Promise.resolve(null),
      plan.fetchOrgInvitations && capabilities.manageOrgs
        ? listBouncerOrgInvitations(env, url.origin, session)
        : Promise.resolve(null),
    ]);

  if (auth.isGuest) {
    return { ...emptySettingsSectionState(section), isGuest: true };
  }

  return {
    section,
    bouncerClients: bouncerClientsRes
      ? bouncerClientsRes.clients.map((c) => ({
          client_id: c.client_id,
          client_name: c.client_name,
          client_type: c.client_type,
          org_id: c.org_id ?? null,
          scopes: c.scopes,
          scope: c.scope,
          agent_name: c.agent_name ?? null,
          agent_kind: c.agent_kind ?? null,
        }))
      : [],
    bouncerClientsError: bouncerClientsRes?.error,
    bouncerOrgs: bouncerOrgsRes?.orgs ?? [],
    orgMembers: orgMembersRes?.members ?? [],
    orgInvitations: orgInvitesRes?.invitations ?? [],
    orgTheme: plan.fetchOrgTheme ? resolveOrgTheme(rawOrgTheme) : null,
    teams: [],
    resolvedMembers: [],
  };
}
