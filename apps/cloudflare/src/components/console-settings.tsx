import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeft,
  ArrowLeftRight,
  Bot,
  Building2,
  ExternalLink,
  FileText,
  KeyRound,
  Loader2,
  LockKeyhole,
  LogOut,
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
import type {
  BouncerOrgInvitationItem,
  BouncerOrgItem,
  BouncerOrgMemberItem,
} from "@/bouncer.ts";
import type {
  ConsoleBouncerClient,
  ConsoleOverview,
  PublicSessionUser,
} from "@/server/console-fns.ts";
import { ConnectionsPanel } from "./connections-panel";
import { ConsoleHeader } from "@/components/console-header";
import { CopyButton } from "@/components/copy-button";
import { CopyableId } from "@/components/copyable-id";
import { OrgThemeCard } from "@/components/org-theme-card";
import { OrgExtensionsCard } from "@/components/org-extensions-card";
import { OrgRenameButton } from "@/components/org-rename-button";
import { SuperadminOrgsCard } from "@/components/superadmin-orgs-card";
import { AuditLogPanel } from "@/components/audit-log-panel";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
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

export type SettingsTab =
  | "connect"
  | "organization"
  | "connections"
  | "appearance"
  | "extensions"
  | "agents"
  | "keys"
  | "audit"
  | "account";

export const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTab;
  label: string;
  icon: typeof Sparkles;
}> = [
  { id: "connect", label: "Connect & MCP", icon: Terminal },
  { id: "organization", label: "Organization", icon: Building2 },
  { id: "connections", label: "Connections", icon: Plug },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "extensions", label: "Extensions", icon: Puzzle },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "keys", label: "API Keys", icon: KeyRound },
  { id: "audit", label: "Audit Log", icon: ScrollText },
  { id: "account", label: "Account & Usage", icon: Shield },
];

interface ConsoleSettingsProps {
  activeTab: SettingsTab;
  origin: string;
  bouncerIssuer: string;
  session: PublicSessionUser;
  initialOverview: ConsoleOverview;
  initialBouncerClients: ConsoleBouncerClient[];
  bouncerClientsError?: string;
  initialBouncerOrgs: BouncerOrgItem[];
  initialOrgMembers: BouncerOrgMemberItem[];
  initialOrgInvitations: BouncerOrgInvitationItem[];
  initialOrgTheme: ResolvedOrgTheme | null;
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

export function ConsoleSettings({
  activeTab,
  origin,
  bouncerIssuer,
  session,
  initialOverview,
  initialBouncerClients,
  bouncerClientsError,
  initialBouncerOrgs,
  initialOrgMembers,
  initialOrgInvitations,
  initialOrgTheme,
}: ConsoleSettingsProps) {
  const navigate = useNavigate();

  // Organization & Members state
  const [orgs, setOrgs] = useState(initialBouncerOrgs);
  const [orgInvitations, setOrgInvitations] = useState(initialOrgInvitations);
  const [orgTheme, setOrgTheme] = useState<ResolvedOrgTheme | null>(initialOrgTheme);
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
  const [signingOut, setSigningOut] = useState(false);

  const [activeRequests, setActiveRequests] = useState(0);
  const sessionSecretsRef = useRef(new Map<string, string>());

  const databaseNames = useMemo(
    () => new Map(initialOverview.databases.map((db) => [db.id, db.name])),
    [initialOverview.databases],
  );
  const isBusy = activeRequests > 0 || signingOut || switchingOrgId !== null;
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

  function trackRequest<T>(fn: () => Promise<T>): Promise<T> {
    setActiveRequests((n) => n + 1);
    return fn().finally(() => setActiveRequests((n) => Math.max(0, n - 1)));
  }

  function selectTab(tab: SettingsTab) {
    void navigate({ to: "/settings", search: { tab }, replace: true });
  }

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
    <div className="flex min-h-screen flex-col">
      {isBusy && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

      <ConsoleHeader
        orgName={initialOverview.name}
        active="settings"
        unreadInboxCount={initialOverview.unreadInboxCount}
        impersonating={session.impersonating}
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
              const isActive = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => selectTab(id)}
                  className={`inline-flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm font-medium whitespace-nowrap transition-colors ${
                    isActive
                      ? "bg-primary/15 text-pink-100 ring-1 ring-primary/35"
                      : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                  }`}
                >
                  <Icon className="size-4 shrink-0" />
                  <span>{label}</span>
                </button>
              );
            })}
          </nav>

          {/* Active Section */}
          <div className="min-w-0 space-y-5">
            {activeTab === "connections" && (
              <ConnectionsPanel key={session.orgId + session.userId} session={session} origin={origin} />
            )}
            {/* CONNECT & MCP */}
            {activeTab === "connect" && (
              <>
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Sparkles className="size-4 text-primary" />
                      MCP Endpoint
                    </CardTitle>
                    <CardDescription>
                      Connect any OAuth 2.1 MCP coding or chat agent directly to this organization.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/70 px-3 py-2">
                      <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground">
                        {origin}/mcp
                      </code>
                      <CopyButton value={`${origin}/mcp`} label="Copy URL" />
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <CopyButton
                        value={`claude mcp add --transport http flamingo ${origin}/mcp`}
                        label="Copy Claude Code command"
                      />
                    </div>
                    <div className="space-y-1 pt-1 text-xs text-muted-foreground">
                      <div className="break-all">
                        RPC URL: <code className="font-mono text-foreground">{origin}/rpc</code>
                      </div>
                      <div className="break-words">
                        OAuth 2.1 Issuer:{" "}
                        <code className="font-mono break-all text-foreground">{bouncerIssuer}</code>
                      </div>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Terminal className="size-4 text-primary" />
                      Flamingo CLI
                    </CardTitle>
                    <CardDescription>
                      Run with npx and Node.js 22 or newer to push sites, watch live streams,
                      and read the bundled guides.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <pre className="overflow-x-auto rounded-lg border border-border bg-background/85 p-3 font-mono text-xs leading-6 text-foreground/90">
{`npx @semistrict/flamingo login --server ${origin}
npx @semistrict/flamingo skill`}
                    </pre>
                    <div className="flex flex-wrap items-center gap-2">
                      <CopyButton
                        value={`npx @semistrict/flamingo login --server ${origin}`}
                        label="Copy login command"
                      />
                      <Button variant="outline" size="sm" render={<a href="/llms.txt" />}>
                        <FileText className="size-3.5" />
                        <span>/llms.txt</span>
                      </Button>
                      <Button variant="outline" size="sm" render={<a href="/auth/me" />}>
                        <ExternalLink className="size-3.5" />
                        <span>Inspect /auth/me</span>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </>
            )}

            {/* ORGANIZATION */}
            {activeTab === "organization" && (
              <>
                <Card>
                  <CardHeader>
                    <CardTitle>API connections</CardTitle>
                    <CardDescription>Manage shared service keys, OAuth applications and access to your provider accounts.</CardDescription>
                  </CardHeader>
                  <CardContent>
                    <Button variant="outline" onClick={() => selectTab("connections")}>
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
                            <select
                              value={inviteRole}
                              onChange={(e) =>
                                setInviteRole(e.target.value === "admin" ? "admin" : "member")
                              }
                              disabled={sendingInvite}
                              className="h-9 rounded-lg border border-input bg-background/80 px-2.5 text-base text-foreground sm:text-sm"
                            >
                              <option value="member">member</option>
                              <option value="admin">admin</option>
                            </select>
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
                      <Users className="size-4 text-emerald-400" />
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
              <>
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Sparkles className="size-4 text-primary" />
                      Quota &amp; Usage
                    </CardTitle>
                    <CardDescription>
                      Operation units used in{" "}
                      <strong className="text-foreground">{initialOverview.name}</strong>.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>
                        <strong className="text-foreground">
                          {initialOverview.quota.opsUsed.toLocaleString()}
                        </strong>{" "}
                        / {initialOverview.quota.opsLimit.toLocaleString()} ops
                      </span>
                      <span className="font-mono">{quotaPct}%</span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-primary transition-all"
                        style={{ width: `${Math.max(quotaPct, 2)}%` }}
                      />
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Shield className="size-4 text-primary" />
                      Identity &amp; Session
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2 text-sm text-muted-foreground">
                    <div>
                      Signed in as{" "}
                      <strong className="text-foreground">
                        {session.name ?? session.username ?? session.bouncerSub}
                      </strong>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>Org ID:</span>
                      <CopyableId
                        value={initialOverview.orgId}
                        label="org ID"
                        className="text-foreground"
                      />
                    </div>
                    {session.bouncerOrgId && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span>Bouncer Org ID:</span>
                        <CopyableId
                          value={session.bouncerOrgId}
                          label="Bouncer org ID"
                          className="text-foreground"
                        />
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>User ID:</span>
                      <CopyableId
                        value={session.userId}
                        label="user ID"
                        className="text-foreground"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>Bouncer Sub:</span>
                      <CopyableId
                        value={session.bouncerSub}
                        label="Bouncer sub"
                        className="text-foreground"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span>Roles:</span>
                      {session.roles.map((r) => (
                        <Badge key={r} variant="secondary" className="font-mono text-[11px]">
                          {r}
                        </Badge>
                      ))}
                    </div>
                    <div className="pt-3">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={signingOut}
                        render={<a href="/auth/logout" onClick={() => setSigningOut(true)} />}
                      >
                        {signingOut ? (
                          <>
                            <Loader2 className="size-3.5 animate-spin" />
                            <span>Signing out…</span>
                          </>
                        ) : (
                          <>
                            <LogOut className="size-3.5" />
                            <span>Sign out</span>
                          </>
                        )}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </>
            )}
          </div>
        </div>
      </main>

      {/* Confirmation Dialog for Agent Revocation */}
      <Dialog
        open={revokeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !revokingClientId) setRevokeTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revoke Bouncer OAuth client?</DialogTitle>
            <DialogDescription>
              This permanently revokes{" "}
              <strong className="text-foreground">
                {revokeTarget?.agent_name ?? revokeTarget?.client_name}
              </strong>{" "}
              (<code className="font-mono text-xs">{revokeTarget?.client_id}</code>) in Bouncer.
              Existing agents using this client will no longer be able to mint tokens.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose
              render={<Button variant="outline" disabled={revokingClientId !== null} />}
            >
              Cancel
            </DialogClose>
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
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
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
