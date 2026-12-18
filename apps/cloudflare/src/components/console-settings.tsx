import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { Link, useParams } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowLeftRight,
  Bot,
  Building2,
  KeyRound,
  Loader2,
  Mail,
  Palette,
  Plug,
  Plus,
  Puzzle,
  ScrollText,
  Shield,
  Sparkles,
  Terminal,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import type { ResolvedOrgTheme } from "@flamingo/protocol";
import type { BouncerOrgInvitationItem } from "@/bouncer.ts";
import type {
  ConsoleBouncerClient,
  ConsoleOverview,
  ConsoleSettingsSection as ConsoleSettingsSectionId,
  PublicSessionUser,
  SettingsSectionState,
} from "@/server/console-fns.ts";
import { ConnectionsPanel } from "./connections-panel";
import { TeamsPanel } from "@/components/settings/teams-panel";
import { ConsoleHeader } from "@/components/console-header";
import { CopyButton } from "@/components/copy-button";
import { CopyableId } from "@/components/copyable-id";
import { OrgThemeCard } from "@/components/org-theme-card";
import { OrgExtensionsCard } from "@/components/org-extensions-card";
import { OrgRenameButton } from "@/components/org-rename-button";
import { SuperadminOrgsCard } from "@/components/superadmin-orgs-card";
import { AuditLogPanel } from "@/components/audit-log-panel";
import { AccountUsagePanel, ConnectMcpPanel } from "@/components/settings/settings-panels";
import { Alert } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { SelectField } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";

export type SettingsTab = ConsoleSettingsSectionId;

export const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTab;
  label: string;
  icon: typeof Sparkles;
}> = [
  { id: "general", label: "General", icon: Building2 },
  { id: "teams", label: "Teams", icon: Users },
  { id: "connect", label: "Connect & MCP", icon: Terminal },
  { id: "connections", label: "Connections", icon: Plug },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "extensions", label: "Extensions", icon: Puzzle },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "keys", label: "API Keys", icon: KeyRound },
  { id: "audit", label: "Audit Log", icon: ScrollText },
  { id: "account", label: "Account & Usage", icon: Shield },
];

interface SettingsShellContextValue {
  origin: string;
  bouncerIssuer: string;
  session: PublicSessionUser;
  initialOverview: ConsoleOverview;
  trackRequest: <T>(fn: () => Promise<T>) => Promise<T>;
  signingOut: boolean;
  setSigningOut: (value: boolean) => void;
}

const SettingsShellContext = createContext<SettingsShellContextValue | null>(null);

function useSettingsShell(): SettingsShellContextValue {
  const ctx = useContext(SettingsShellContext);
  if (!ctx) {
    throw new Error("ConsoleSettingsSection must be rendered inside ConsoleSettingsShell.");
  }
  return ctx;
}

interface ConsoleSettingsShellProps {
  activeTab: SettingsTab;
  origin: string;
  bouncerIssuer: string;
  session: PublicSessionUser;
  initialOverview: ConsoleOverview;
  children: ReactNode;
}

export function ConsoleSettingsShell({
  activeTab,
  origin,
  bouncerIssuer,
  session,
  initialOverview,
  children,
}: ConsoleSettingsShellProps) {
  const routeParams = useParams({ strict: false }) as { section?: string };
  const effectiveTab: SettingsTab = routeParams.section === "teams" ? "teams" : activeTab;
  const [activeRequests, setActiveRequests] = useState(0);
  const [signingOut, setSigningOut] = useState(false);

  const trackRequest = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    setActiveRequests((n) => n + 1);
    return fn().finally(() => setActiveRequests((n) => Math.max(0, n - 1)));
  }, []);

  const isBusy = activeRequests > 0 || signingOut;
  const ctxValue = useMemo<SettingsShellContextValue>(
    () => ({
      origin,
      bouncerIssuer,
      session,
      initialOverview,
      trackRequest,
      signingOut,
      setSigningOut,
    }),
    [origin, bouncerIssuer, session, initialOverview, trackRequest, signingOut],
  );

  return (
    <SettingsShellContext.Provider value={ctxValue}>
      <div className="flex min-h-screen flex-col">
        {isBusy && (
          <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
        )}

        <ConsoleHeader
          orgName={initialOverview.name}
          orgId={initialOverview.orgId}
          active="settings"
          unreadInboxCount={initialOverview.unreadInboxCount}
          impersonating={session.impersonating}
          databases={initialOverview.databases}
        />

        <main className="mx-auto w-full max-w-5xl flex-1 px-4 pt-6 pb-20 sm:px-5 sm:pt-8">
          <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <Link
                to="/"
                className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
              >
                <ArrowLeft className="size-3.5" />
                <span>Databases</span>
              </Link>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Settings</h1>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-[200px_minmax(0,1fr)]">
            {/* Sidebar Nav (horizontal scroll pills on mobile, vertical rail on md+) */}
            <nav
              aria-label="Settings sections"
              className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 md:mx-0 md:flex-col md:overflow-visible md:px-0 md:pb-0"
            >
              {SETTINGS_TABS.map(({ id, label, icon: Icon }) => {
                const isActive = effectiveTab === id;
                return (
                  <Link
                    key={id}
                    to="/settings/$section"
                    params={{ section: id }}
                    className={`inline-flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium whitespace-nowrap transition-colors ${
                      isActive
                        ? "bg-primary/15 text-primary ring-1 ring-primary/35 dark:text-pink-100"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    }`}
                  >
                    <Icon className="size-4 shrink-0" />
                    <span>{label}</span>
                  </Link>
                );
              })}
            </nav>

            {/* Active Section */}
            <div className="min-w-0 space-y-5">{children}</div>
          </div>
        </main>
      </div>
    </SettingsShellContext.Provider>
  );
}

interface ConsoleSettingsSectionProps {
  activeTab: SettingsTab;
  sectionData: SettingsSectionState;
}

interface StatusBanner {
  kind: "default" | "success" | "destructive";
  title: string;
  detail?: string;
  copyValue?: string;
  copyLabel?: string;
}

function switchOrganization(organizationId: string): Promise<Response> {
  return fetch("/auth/switch-org", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organization_id: organizationId }),
  });
}

export function ConsoleSettingsSection({
  activeTab,
  sectionData,
}: ConsoleSettingsSectionProps) {
  const { origin, bouncerIssuer, session, initialOverview, trackRequest, signingOut, setSigningOut } =
    useSettingsShell();

  const initialBouncerClients = sectionData.bouncerClients;
  const bouncerClientsError = sectionData.bouncerClientsError;
  const initialBouncerOrgs = sectionData.bouncerOrgs;
  const initialOrgMembers = sectionData.orgMembers;
  const initialOrgInvitations = sectionData.orgInvitations;
  const initialOrgTheme = sectionData.orgTheme;

  // Organization & Members state
  const [orgs, setOrgs] = useState(initialBouncerOrgs);
  const [orgInvitations, setOrgInvitations] = useState(initialOrgInvitations);
  const [orgTheme, setOrgTheme] = useState<ResolvedOrgTheme | null>(initialOrgTheme);
  useEffect(() => {
    setOrgs(initialBouncerOrgs);
  }, [initialBouncerOrgs]);
  useEffect(() => {
    setOrgInvitations(initialOrgInvitations);
  }, [initialOrgInvitations]);
  useEffect(() => {
    setOrgTheme(initialOrgTheme);
  }, [initialOrgTheme]);
  const [newOrgName, setNewOrgName] = useState("");
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [sendingInvite, setSendingInvite] = useState(false);
  const [inviteStatus, setInviteStatus] = useState<StatusBanner | null>(null);
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null);

  // Agents state
  const [agents, setAgents] = useState(initialBouncerClients);
  useEffect(() => {
    setAgents(initialBouncerClients);
  }, [initialBouncerClients]);
  const [newAgentIds, setNewAgentIds] = useState<Set<string>>(() => new Set());
  const [agentName, setAgentName] = useState("");
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [agentStatus, setAgentStatus] = useState<StatusBanner | null>(null);
  const [mintingClientId, setMintingClientId] = useState<string | null>(null);
  const [agentTokenStatus, setAgentTokenStatus] = useState<StatusBanner | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ConsoleBouncerClient | null>(null);
  const [revokingClientId, setRevokingClientId] = useState<string | null>(null);

  // API Keys & Account state
  const [issuingKey, setIssuingKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<StatusBanner | null>(null);

  const sessionSecretsRef = useRef(new Map<string, string>());

  const quotaPct = useMemo(() => {
    if (!initialOverview.quota.opsLimit) return 0;
    return Math.min(
      100,
      Math.round((initialOverview.quota.opsUsed / initialOverview.quota.opsLimit) * 100),
    );
  }, [initialOverview.quota.opsLimit, initialOverview.quota.opsUsed]);

  const sessionHeaders: Record<string, string> = session.sessionId
    ? { "X-Flamingo-Session-Id": session.sessionId }
    : {};

  async function handleCreateOrg(e: FormEvent) {
    e.preventDefault();
    const trimmed = newOrgName.trim();
    if (!trimmed || creatingOrg) return;
    setCreatingOrg(true);

    await trackRequest(async () => {
      try {
        const res = await fetch("/api/console/orgs", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ name: trimmed }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          toastManager.add({ title: "Failed to create organization", description: msg, type: "error" });
          return;
        }
        const created = data as { organization: { id: string; name: string; slug: string } };
        setNewOrgName("");
        setOrgs((prev) => [
          ...prev,
          {
            id: created.organization.id,
            name: created.organization.name,
            slug: created.organization.slug,
            domains: [],
            auto_join_domains: false,
            auto_domain_org: false,
            roles: ["admin"],
            status: "active",
          },
        ]);
        toastManager.add({
          title: `Created organization "${created.organization.name}"`,
          description: "Switching active org…",
          type: "success",
        });
        const switched = await switchOrganization(created.organization.id);
        if (!switched.ok) {
          const msg = formatApiError(await switched.json().catch(() => ({})), switched.status);
          toastManager.add({ title: "Failed to switch org", description: msg, type: "error" });
          return;
        }
        window.location.reload();
      } catch (err) {
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Failed to create organization",
          type: "error",
        });
      } finally {
        setCreatingOrg(false);
      }
    });
  }

  async function handleSwitchOrg(targetOrgId: string) {
    if (switchingOrgId || targetOrgId === session.bouncerOrgId) return;
    setSwitchingOrgId(targetOrgId);
    await trackRequest(async () => {
      try {
        const res = await switchOrganization(targetOrgId);
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          toastManager.add({ title: "Failed to switch org", description: msg, type: "error" });
          setSwitchingOrgId(null);
          return;
        }
        toastManager.add({ title: "Switched organization", type: "success" });
        window.location.reload();
      } catch (err) {
        toastManager.add({
          title: "Network error",
          description: err instanceof Error ? err.message : "Failed to switch org",
          type: "error",
        });
        setSwitchingOrgId(null);
      }
    });
  }

  async function handleSendInvite(e: FormEvent) {
    e.preventDefault();
    const email = inviteEmail.trim();
    if (!email || sendingInvite) return;
    setSendingInvite(true);
    setInviteStatus({ kind: "default", title: `Sending invitation to ${email}…` });

    await trackRequest(async () => {
      try {
        const res = await fetch("/api/console/orgs/invitations", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ email, role: inviteRole }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setInviteStatus({ kind: "destructive", title: "Invitation failed", detail: msg });
          toastManager.add({ title: "Invitation failed", description: msg, type: "error" });
          return;
        }
        const inv = data as BouncerOrgInvitationItem;
        setInviteEmail("");
        setOrgInvitations((prev) => [inv, ...prev]);
        setInviteStatus({
          kind: "success",
          title: `Invitation sent to ${email}`,
          detail: inv.accept_invitation_url ?? `Invitation ID: ${inv.id}`,
          copyValue: inv.accept_invitation_url,
          copyLabel: "Copy Invite Link",
        });
        toastManager.add({ title: `Invited ${email}`, type: "success" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setInviteStatus({ kind: "destructive", title: "Invitation failed", detail: msg });
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      } finally {
        setSendingInvite(false);
      }
    });
  }

  async function handleRevokeInvite(invitationId: string) {
    if (revokingInviteId) return;
    setRevokingInviteId(invitationId);
    await trackRequest(async () => {
      try {
        const res = await fetch(
          `/api/console/orgs/invitations/${encodeURIComponent(invitationId)}`,
          { method: "DELETE", headers: sessionHeaders },
        );
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          toastManager.add({
            title: "Failed to revoke invitation",
            description: formatApiError(data, res.status),
            type: "error",
          });
          return;
        }
        setOrgInvitations((prev) => prev.filter((i) => i.id !== invitationId));
        toastManager.add({ title: "Invitation revoked", type: "success" });
      } finally {
        setRevokingInviteId(null);
      }
    });
  }

  async function handleIssueApiKey() {
    if (issuingKey) return;
    setIssuingKey(true);
    setKeyStatus({
      kind: "default",
      title: "Minting user API key…",
      detail: "Generating an API key.",
    });

    await trackRequest(async () => {
      try {
        const res = await fetch("/api/console/api-keys", {
          method: "POST",
          headers: sessionHeaders,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setKeyStatus({ kind: "destructive", title: "Failed to issue API key", detail: msg });
          toastManager.add({ title: "Failed to issue API key", description: msg, type: "error" });
          return;
        }
        const issued = data as { apiKey: string };
        setKeyStatus({
          kind: "success",
          title: "API Key minted (copy now — shown once)",
          detail: issued.apiKey,
          copyValue: issued.apiKey,
          copyLabel: "Copy Key",
        });
        toastManager.add({ title: "User API key minted", type: "success" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setKeyStatus({ kind: "destructive", title: "Failed to issue API key", detail: msg });
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      } finally {
        setIssuingKey(false);
      }
    });
  }

  async function handleRegisterAgent(e: FormEvent) {
    e.preventDefault();
    const trimmed = agentName.trim();
    if (!trimmed || creatingAgent) return;

    setCreatingAgent(true);
    setAgentStatus({
      kind: "default",
      title: `Registering "${trimmed}"…`,
      detail: "Creating confidential OAuth 2.1 client and minting signed bearer token.",
    });

    await trackRequest(async () => {
      try {
        const res = await fetch("/api/console/agents", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...sessionHeaders },
          body: JSON.stringify({ name: trimmed, kind: "coding", scopes: ["*"] }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setAgentStatus({ kind: "destructive", title: "Agent registration failed", detail: msg });
          toastManager.add({ title: "Agent registration failed", description: msg, type: "error" });
          return;
        }
        const created = data as {
          clientId: string;
          clientSecret: string;
          name: string;
          kind: string;
          scopes: string[];
          accessToken: string;
          tokenEndpoint: string;
          resource: string;
          orgId?: string | null;
        };
        sessionSecretsRef.current.set(created.clientId, created.clientSecret);
        setAgentName("");
        setAgents((prev) => [
          {
            client_id: created.clientId,
            client_name: created.name,
            client_type: "confidential",
            org_id: created.orgId ?? null,
            scopes: created.scopes,
            scope: created.scopes.join(" "),
            agent_name: created.name,
            agent_kind: created.kind,
          },
          ...prev,
        ]);
        setNewAgentIds((prev) => new Set(prev).add(created.clientId));

        const detail = [
          created.accessToken,
          "",
          `client_id=${created.clientId}`,
          `client_secret=${created.clientSecret}`,
          `token_endpoint=${created.tokenEndpoint}`,
          `resource=${created.resource}`,
        ].join("\n");

        setAgentStatus({
          kind: "success",
          title: `Registered "${created.name}" & minted bearer token`,
          detail,
          copyValue: created.accessToken,
          copyLabel: "Copy Token",
        });
        toastManager.add({
          title: `Registered "${created.name}"`,
          description: created.clientId,
          type: "success",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setAgentStatus({ kind: "destructive", title: "Agent registration failed", detail: msg });
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      } finally {
        setCreatingAgent(false);
      }
    });
  }

  async function handleMintToken(clientId: string) {
    if (mintingClientId) return;
    setMintingClientId(clientId);
    const cachedSecret = sessionSecretsRef.current.get(clientId);
    setAgentTokenStatus({
      kind: "default",
      title: cachedSecret
        ? `Minting bearer token for ${clientId}…`
        : `Rotating secret & minting bearer token for ${clientId}…`,
    });

    await trackRequest(async () => {
      try {
        const res = await fetch(
          `/api/console/agents/${encodeURIComponent(clientId)}/token`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", ...sessionHeaders },
            body: JSON.stringify(cachedSecret ? { clientSecret: cachedSecret } : {}),
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setAgentTokenStatus({
            kind: "destructive",
            title: "Failed to mint bearer token",
            detail: msg,
          });
          toastManager.add({ title: "Mint token failed", description: msg, type: "error" });
          return;
        }
        const minted = data as {
          clientId: string;
          clientSecret?: string;
          rotated?: boolean;
          accessToken: string;
          tokenEndpoint: string;
          resource: string;
        };
        if (minted.clientSecret) {
          sessionSecretsRef.current.set(minted.clientId, minted.clientSecret);
        }
        const detail = [
          minted.accessToken,
          "",
          `client_id=${minted.clientId}`,
          ...(minted.clientSecret ? [`client_secret=${minted.clientSecret}`] : []),
          `token_endpoint=${minted.tokenEndpoint}`,
          `resource=${minted.resource}`,
        ].join("\n");

        setAgentTokenStatus({
          kind: "success",
          title: minted.rotated
            ? `Rotated secret & minted bearer token for ${clientId}`
            : `Minted fresh bearer token for ${clientId}`,
          detail,
          copyValue: minted.accessToken,
          copyLabel: "Copy Token",
        });
        toastManager.add({ title: `Bearer token minted for ${clientId}`, type: "success" });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setAgentTokenStatus({
          kind: "destructive",
          title: "Failed to mint bearer token",
          detail: msg,
        });
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      } finally {
        setMintingClientId(null);
      }
    });
  }

  async function confirmRevokeAgent() {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setRevokingClientId(target.client_id);

    await trackRequest(async () => {
      try {
        const res = await fetch(
          `/api/console/agents/${encodeURIComponent(target.client_id)}`,
          { method: "DELETE", headers: sessionHeaders },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          toastManager.add({ title: "Revoke failed", description: msg, type: "error" });
          return;
        }
        sessionSecretsRef.current.delete(target.client_id);
        setAgents((prev) => prev.filter((a) => a.client_id !== target.client_id));
        setRevokeTarget(null);
        toastManager.add({
          title: `Revoked ${target.agent_name ?? target.client_name}`,
          description: target.client_id,
          type: "success",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      } finally {
        setRevokingClientId(null);
      }
    });
  }

  return (
    <>
      {activeTab === "connections" && (
        <ConnectionsPanel key={session.orgId + session.userId} session={session} origin={origin} />
      )}
      {activeTab === "teams" && (
        <TeamsPanel
          orgName={session.orgName ?? initialOverview.name}
          currentUserId={session.userId}
          isOrgAdmin={initialOverview.isOrgAdmin || session.roles.includes("admin")}
          isGuest={Boolean(sectionData.isGuest || initialOverview.isGuest)}
          sessionId={session.sessionId}
          initialTeams={sectionData.teams}
          initialMembers={sectionData.resolvedMembers}
          trackRequest={trackRequest}
        />
      )}
      {/* CONNECT & MCP */}
      {activeTab === "connect" && (
        <ConnectMcpPanel origin={origin} bouncerIssuer={bouncerIssuer} />
      )}

      {/* GENERAL / ORGANIZATION */}
      {activeTab === "general" && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>API connections</CardTitle>
              <CardDescription>Manage shared service keys, OAuth applications and access to your provider accounts.</CardDescription>
            </CardHeader>
            <CardContent>
              <Button
                variant="outline"
                render={<Link to="/settings/$section" params={{ section: "connections" }} />}
              >
                Manage API connections
              </Button>
            </CardContent>
          </Card>
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Building2 className="size-4 text-primary" />
                      Organizations
                    </CardTitle>
                    <CardDescription>
                      Switch active workspace or create a new shared organization via Bouncer.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-4">
                    <form onSubmit={handleCreateOrg} className="flex flex-wrap items-center gap-2.5">
                      <Input
                        value={newOrgName}
                        onChange={(e) => setNewOrgName(e.target.value)}
                        placeholder="New org name (e.g. Acme Engineering)"
                        required
                        disabled={creatingOrg}
                        className="w-full sm:max-w-xs"
                      />
                      <Button type="submit" disabled={creatingOrg}>
                        {creatingOrg ? (
                          <>
                            <Loader2 className="size-4 animate-spin" />
                            <span>Creating…</span>
                          </>
                        ) : (
                          <>
                            <Plus className="size-4" />
                            <span>Create Organization</span>
                          </>
                        )}
                      </Button>
                    </form>

                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Organization</TableHead>
                          <TableHead>Roles</TableHead>
                          <TableHead>Status</TableHead>
                          <TableHead>Action</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {orgs.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={4} className="text-muted-foreground">
                              You&apos;re in a personal workspace. Create an organization above to
                              invite coworkers and share databases.
                            </TableCell>
                          </TableRow>
                        ) : (
                          orgs.map((org) => {
                            const isCurrent = org.id === session.bouncerOrgId;
                            const isSwitching = switchingOrgId === org.id;
                            return (
                              <TableRow key={org.id}>
                                <TableCell>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="font-semibold text-foreground">{org.name}</span>
                                    {org.auto_domain_org && (
                                      <Badge variant="outline" className="text-[10px]">
                                        Auto-domain
                                      </Badge>
                                    )}
                                  </div>
                                  <code className="font-mono text-xs text-muted-foreground">
                                    {org.id}
                                  </code>
                                  {org.domains.length > 0 && (
                                    <div className="mt-1 flex flex-wrap gap-1">
                                      {org.domains.map((domain) => (
                                        <Badge
                                          key={domain}
                                          variant={org.auto_join_domains ? "success" : "secondary"}
                                          className="font-mono text-[10px]"
                                        >
                                          @{domain}
                                        </Badge>
                                      ))}
                                    </div>
                                  )}
                                </TableCell>
                                <TableCell>
                                  <div className="flex flex-wrap gap-1">
                                    {org.roles.map((r) => (
                                      <Badge
                                        key={r}
                                        variant="secondary"
                                        className="font-mono text-[10px]"
                                      >
                                        {r}
                                      </Badge>
                                    ))}
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <Badge variant={isCurrent ? "success" : "outline"}>
                                    {isCurrent ? "Active" : org.status}
                                  </Badge>
                                </TableCell>
                                <TableCell>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {isCurrent ? (
                                      <span className="text-xs text-muted-foreground">Current</span>
                                    ) : (
                                      <Button
                                        size="xs"
                                        variant="outline"
                                        disabled={switchingOrgId !== null}
                                        onClick={() => handleSwitchOrg(org.id)}
                                      >
                                        {isSwitching ? (
                                          <Loader2 className="size-3 animate-spin" />
                                        ) : (
                                          <ArrowLeftRight className="size-3" />
                                        )}
                                        <span>Switch</span>
                                      </Button>
                                    )}
                                    {(org.roles.includes("admin") || session.superadmin) && (
                                      <OrgRenameButton
                                        orgId={org.id}
                                        currentName={org.name}
                                        sessionId={session.sessionId}
                                        onRenamed={(nextName) =>
                                          setOrgs((prev) =>
                                            prev.map((o) =>
                                              o.id === org.id ? { ...o, name: nextName } : o,
                                            ),
                                          )
                                        }
                                      />
                                    )}
                                  </div>
                                </TableCell>
                              </TableRow>
                            );
                          })
                        )}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <UserPlus className="size-4 text-primary" />
                      Invite Coworker
                    </CardTitle>
                    <CardDescription>
                      Send a Bouncer invitation email for{" "}
                      <strong className="text-foreground">
                        {session.orgName ?? initialOverview.name}
                      </strong>
                      .
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {!session.bouncerOrgId ? (
                      <Alert>
                        <div>
                          Create or switch into a shared organization above to invite coworkers.
                        </div>
                      </Alert>
                    ) : (
                      <>
                        <form onSubmit={handleSendInvite} className="space-y-2.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <Input
                              type="email"
                              value={inviteEmail}
                              onChange={(e) => setInviteEmail(e.target.value)}
                              placeholder="coworker@company.com"
                              required
                              disabled={sendingInvite}
                              className="min-w-0 flex-1 basis-44"
                            />
                            <SelectField
                              aria-label="Invitation role"
                              className="w-32"
                              value={inviteRole}
                              onValueChange={(next) =>
                                setInviteRole(next === "admin" ? "admin" : "member")
                              }
                              disabled={sendingInvite}
                              options={[
                                { value: "member", label: "member" },
                                { value: "admin", label: "admin" },
                              ]}
                            />
                          </div>
                          <Button type="submit" disabled={sendingInvite}>
                            {sendingInvite ? (
                              <>
                                <Loader2 className="size-4 animate-spin" />
                                <span>Inviting…</span>
                              </>
                            ) : (
                              <>
                                <Mail className="size-4" />
                                <span>Send Invitation</span>
                              </>
                            )}
                          </Button>
                        </form>
                        {inviteStatus && <StatusBannerAlert banner={inviteStatus} />}
                      </>
                    )}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Users className="size-4 text-emerald-600 dark:text-emerald-400" />
                      Members ({initialOrgMembers.length})
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Member</TableHead>
                          <TableHead>Roles</TableHead>
                          <TableHead>Status</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {initialOrgMembers.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={3} className="text-muted-foreground">
                              {session.bouncerOrgId
                                ? "No members returned."
                                : "Personal workspace (only you)."}
                            </TableCell>
                          </TableRow>
                        ) : (
                          initialOrgMembers.map((m) => (
                            <TableRow key={m.id}>
                              <TableCell>
                                <code className="font-mono text-xs">{m.user_sub ?? m.id}</code>
                                {m.user_sub === session.bouncerSub && (
                                  <Badge variant="outline" className="ml-1.5 text-[10px]">
                                    you
                                  </Badge>
                                )}
                              </TableCell>
                              <TableCell>
                                <div className="flex flex-wrap gap-1">
                                  {m.roles.map((r) => (
                                    <Badge
                                      key={r}
                                      variant="secondary"
                                      className="font-mono text-[10px]"
                                    >
                                      {r}
                                    </Badge>
                                  ))}
                                </div>
                              </TableCell>
                              <TableCell>
                                <Badge variant={m.status === "active" ? "success" : "outline"}>
                                  {m.status}
                                </Badge>
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>

                {orgInvitations.length > 0 && (
                  <Card>
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        <Mail className="size-4 text-primary" />
                        Pending Invitations ({orgInvitations.length})
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Invitee</TableHead>
                            <TableHead>Role</TableHead>
                            <TableHead>State</TableHead>
                            <TableHead>Action</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {orgInvitations.map((inv) => (
                            <TableRow key={inv.id}>
                              <TableCell>
                                <code className="font-mono text-xs">{inv.invited_hint}</code>
                              </TableCell>
                              <TableCell>
                                <Badge variant="secondary" className="font-mono text-[10px]">
                                  {inv.role_slug}
                                </Badge>
                              </TableCell>
                              <TableCell>
                                <Badge variant="outline">{inv.state}</Badge>
                              </TableCell>
                              <TableCell>
                                <Button
                                  size="xs"
                                  variant="destructive"
                                  disabled={revokingInviteId === inv.id}
                                  onClick={() => handleRevokeInvite(inv.id)}
                                >
                                  <Trash2 className="size-3" />
                                  <span>Revoke</span>
                                </Button>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </CardContent>
                  </Card>
                )}

                {session.superadmin && <SuperadminOrgsCard />}
              </>
            )}

            {/* APPEARANCE (HOSTED PAGE THEME) */}
            {activeTab === "appearance" && orgTheme && (
              <OrgThemeCard
                orgName={session.orgName ?? initialOverview.name}
                isOrgAdmin={session.roles.includes("admin")}
                initialTheme={orgTheme}
                onThemeChange={setOrgTheme}
              />
            )}

            {/* EXTENSIONS (ORG-WIDE SITE EXTENSIONS) */}
            {activeTab === "extensions" && (
              <OrgExtensionsCard
                orgId={session.orgId}
                orgName={session.orgName ?? initialOverview.name}
                isOrgAdmin={session.roles.includes("admin")}
              />
            )}

            {/* AGENTS */}
            {activeTab === "agents" && (
              <>
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Bot className="size-4 text-primary" />
                      Register Agent
                    </CardTitle>
                    <CardDescription>
                      Create a confidential OAuth 2.1 client in Bouncer and mint a signed bearer
                      token for <code className="font-mono text-xs">/mcp</code>.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <form
                      onSubmit={handleRegisterAgent}
                      className="flex flex-wrap items-center gap-2"
                    >
                      <Input
                        value={agentName}
                        onChange={(e) => setAgentName(e.target.value)}
                        placeholder="pi-agent"
                        required
                        disabled={creatingAgent}
                        className="min-w-0 flex-1 basis-44"
                      />
                      <Button type="submit" disabled={creatingAgent}>
                        {creatingAgent ? (
                          <>
                            <Loader2 className="size-4 animate-spin" />
                            <span>Creating…</span>
                          </>
                        ) : (
                          <span>Register &amp; Mint Token</span>
                        )}
                      </Button>
                    </form>
                    {agentStatus && <StatusBannerAlert banner={agentStatus} />}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Bot className="size-4 text-primary" />
                      Registered Agents ({agents.length})
                    </CardTitle>
                    <CardDescription>
                      Mint fresh MCP bearer tokens or revoke static agent clients.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {agentTokenStatus && <StatusBannerAlert banner={agentTokenStatus} />}

                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Agent / Client ID</TableHead>
                          <TableHead>Kind</TableHead>
                          <TableHead>Scopes</TableHead>
                          <TableHead>Actions</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {agents.length === 0 ? (
                          <TableRow>
                            <TableCell colSpan={4} className="text-muted-foreground">
                              {bouncerClientsError ??
                                "No agent clients registered yet. Register one above to get OAuth 2.1 credentials."}
                            </TableCell>
                          </TableRow>
                        ) : (
                          agents.map((client) => {
                            const isMinting = mintingClientId === client.client_id;
                            const scopesText = (
                              client.scopes.length ? client.scopes : [client.scope]
                            )
                              .filter(Boolean)
                              .join(", ");
                            return (
                              <TableRow
                                key={client.client_id}
                                className={
                                  newAgentIds.has(client.client_id)
                                    ? "bg-emerald-500/8 transition-colors"
                                    : undefined
                                }
                              >
                                <TableCell>
                                  <div className="font-semibold text-foreground">
                                    {client.agent_name ?? client.client_name}
                                  </div>
                                  <div className="mt-1 flex items-center">
                                    <CopyableId value={client.client_id} label="client ID" />
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <Badge variant="secondary" className="font-mono text-[11px]">
                                    {client.agent_kind ?? client.client_type}
                                  </Badge>
                                </TableCell>
                                <TableCell>
                                  <code className="font-mono text-xs text-muted-foreground">
                                    {scopesText || "*"}
                                  </code>
                                </TableCell>
                                <TableCell>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {client.client_type === "confidential" && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        disabled={isMinting}
                                        onClick={() => handleMintToken(client.client_id)}
                                      >
                                        {isMinting ? (
                                          <>
                                            <Loader2 className="size-3.5 animate-spin" />
                                            <span>Minting…</span>
                                          </>
                                        ) : (
                                          <span>Mint Token</span>
                                        )}
                                      </Button>
                                    )}
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="destructive"
                                      onClick={() => setRevokeTarget(client)}
                                    >
                                      <Trash2 className="size-3.5" />
                                      <span>Revoke</span>
                                    </Button>
                                  </div>
                                </TableCell>
                              </TableRow>
                            );
                          })
                        )}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              </>
            )}

            {/* API KEYS */}
            {activeTab === "keys" && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <KeyRound className="size-4 text-primary" />
                    User API Keys
                  </CardTitle>
                  <CardDescription>
                    Create an API key (<code className="font-mono text-xs">flg_…</code>)
                    for <code className="font-mono text-xs">@flamingo/client</code>. Note:{" "}
                    <code className="font-mono text-xs">/mcp</code> and the CLI use OAuth 2.1 tokens
                    instead.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <Button type="button" onClick={handleIssueApiKey} disabled={issuingKey}>
                    {issuingKey ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        <span>Issuing…</span>
                      </>
                    ) : (
                      <>
                        <KeyRound className="size-4" />
                        <span>Issue User API Key</span>
                      </>
                    )}
                  </Button>
                  {keyStatus && <StatusBannerAlert banner={keyStatus} />}
                </CardContent>
              </Card>
            )}

            {/* AUDIT LOG */}
            {activeTab === "audit" && <AuditLogPanel scope="org" />}

            {/* ACCOUNT & USAGE */}
            {activeTab === "account" && (
              <AccountUsagePanel
                overview={initialOverview}
                session={session}
                quotaPct={quotaPct}
                signingOut={signingOut}
                onSignOut={() => setSigningOut(true)}
              />
            )}

      {/* Confirmation Dialog for Agent Revocation */}
      <AlertDialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !revokingClientId) setRevokeTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke Bouncer OAuth client?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently revokes{" "}
              <strong className="text-foreground">
                {revokeTarget?.agent_name ?? revokeTarget?.client_name}
              </strong>{" "}
              (<code className="font-mono text-xs">{revokeTarget?.client_id}</code>) in Bouncer.
              Existing agents using this client will no longer be able to mint tokens.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokingClientId !== null}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={revokingClientId !== null}
              onClick={confirmRevokeAgent}
            >
              {revokingClientId ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Revoking…</span>
                </>
              ) : (
                <span>Revoke Client</span>
              )}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function StatusBannerAlert({ banner }: { banner: StatusBanner }) {
  return (
    <Alert variant={banner.kind}>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-medium">{banner.title}</div>
        {banner.detail && (
          <pre className="font-mono text-xs break-all whitespace-pre-wrap opacity-90">
            {banner.detail}
          </pre>
        )}
      </div>
      {banner.copyValue && (
        <CopyButton
          value={banner.copyValue}
          label={banner.copyLabel ?? "Copy"}
          className="shrink-0"
        />
      )}
    </Alert>
  );
}
