import { useMemo, useRef, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowLeftRight,
  Bot,
  BookOpen,
  Building2,
  Database,
  ExternalLink,
  KeyRound,
  LayoutTemplate,
  Loader2,
  LogOut,
  Mail,
  Plus,
  Search,
  Shield,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import type {
  BouncerOrgInvitationItem,
  BouncerOrgItem,
  BouncerOrgMemberItem,
} from "@/bouncer.ts";
import type { DatabaseTemplateInfo, ResolvedOrgTheme } from "@flamingo/protocol";
import type {
  ConsoleBouncerClient,
  ConsoleOverview,
  PublicSessionUser,
} from "@/server/console-fns.ts";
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
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toastManager } from "@/components/ui/toast";
import { CopyButton } from "@/components/copy-button";
import { OrgThemeCard } from "@/components/org-theme-card";

interface ConsoleDashboardProps {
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

type ConsoleTab = "overview" | "databases" | "org" | "agents" | "keys";

/** The id the API accepts for a template: `<orgId>/<databaseId>`. */
function templateId(t: DatabaseTemplateInfo): string {
  return `${t.orgId}/${t.databaseId}`;
}

function formatApiError(data: unknown, status: number): string {
  if (data && typeof data === "object" && "error" in data) {
    const err = (data as { error?: { message?: string; hint?: string } }).error;
    if (err?.message) {
      return err.hint ? `${err.message} (${err.hint})` : err.message;
    }
  }
  return `Request failed (HTTP ${status})`;
}

/** Re-scope the Bouncer session to another organization (Bouncer's `POST /auth/switch-org`). */
function switchOrganization(organizationId: string): Promise<Response> {
  return fetch("/auth/switch-org", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organization_id: organizationId }),
  });
}

export function ConsoleDashboard({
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
}: ConsoleDashboardProps) {
  const [activeTab, setActiveTab] = useState<ConsoleTab>("overview");
  const [databases, setDatabases] = useState(initialOverview.databases);
  const templates = initialOverview.templates;
  const ownTemplateIds = useMemo(
    () => new Set(templates.filter((t) => t.orgId === initialOverview.orgId).map((t) => t.databaseId)),
    [templates, initialOverview.orgId],
  );
  const [newDbIds, setNewDbIds] = useState<Set<string>>(() => new Set());
  const [agents, setAgents] = useState(initialBouncerClients);
  const [newAgentIds, setNewAgentIds] = useState<Set<string>>(() => new Set());

  // Org & Members state
  const [orgs, setOrgs] = useState(initialBouncerOrgs);
  const [orgInvitations, setOrgInvitations] = useState(initialOrgInvitations);
  const [newOrgName, setNewOrgName] = useState("");
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [sendingInvite, setSendingInvite] = useState(false);
  const [inviteStatus, setInviteStatus] = useState<StatusBanner | null>(null);
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null);

  const [dbName, setDbName] = useState("");
  // `<orgId>/<databaseId>` of the template to start from; empty for an empty database.
  const [dbTemplate, setDbTemplate] = useState("");
  const [creatingDb, setCreatingDb] = useState(false);
  const [dbStatus, setDbStatus] = useState<StatusBanner | null>(null);

  const [issuingKey, setIssuingKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<StatusBanner | null>(null);

  const [agentName, setAgentName] = useState("");
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [agentStatus, setAgentStatus] = useState<StatusBanner | null>(null);

  const [mintingClientId, setMintingClientId] = useState<string | null>(null);
  const [agentTokenStatus, setAgentTokenStatus] = useState<StatusBanner | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<ConsoleBouncerClient | null>(null);
  const [revokingClientId, setRevokingClientId] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  const [activeRequests, setActiveRequests] = useState(0);
  const sessionSecretsRef = useRef(new Map<string, string>());

  const isBusy = activeRequests > 0 || signingOut || switchingOrgId !== null;
  const quotaPct = useMemo(() => {
    if (!initialOverview.quota.opsLimit) return 0;
    return Math.min(
      100,
      Math.round((initialOverview.quota.opsUsed / initialOverview.quota.opsLimit) * 100),
    );
  }, [initialOverview.quota.opsLimit, initialOverview.quota.opsUsed]);

  function trackRequest<T>(fn: () => Promise<T>): Promise<T> {
    setActiveRequests((n) => n + 1);
    return fn().finally(() => setActiveRequests((n) => Math.max(0, n - 1)));
  }

  async function handleCreateDatabase(e: FormEvent) {
    e.preventDefault();
    const template = templates.find((t) => templateId(t) === dbTemplate) ?? null;
    const trimmed = dbName.trim() || template?.title || "";
    if (!trimmed || creatingDb) return;

    setCreatingDb(true);
    setDbStatus({
      kind: "default",
      title: `Creating database "${trimmed}"…`,
      detail: template
        ? `Copying rules, documents and assets from the "${template.title}" template.`
        : "Initializing SQLite Durable Object and granting owner/developer roles.",
    });

    await trackRequest(async () => {
      try {
        const res = await fetch("/api/console/databases", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: trimmed, ...(template ? { template: templateId(template) } : {}) }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setDbStatus({ kind: "destructive", title: "Failed to create database", detail: msg });
          toastManager.add({ title: "Database creation failed", description: msg, type: "error" });
          return;
        }
        const created = data as { id: string; name: string; createdAt?: string };
        setDbName("");
        setDbTemplate("");
        setDatabases((prev) => [
          ...prev,
          {
            id: created.id,
            name: created.name,
            createdAt: created.createdAt ?? new Date().toISOString(),
          },
        ]);
        setNewDbIds((prev) => new Set(prev).add(created.id));
        setDbStatus({
          kind: "success",
          title: `Created database "${created.name}"`,
          detail: created.id,
          copyValue: created.id,
          copyLabel: "Copy ID",
        });
        toastManager.add({
          title: `Created database "${created.name}"`,
          description: created.id,
          type: "success",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setDbStatus({ kind: "destructive", title: "Failed to create database", detail: msg });
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      } finally {
        setCreatingDb(false);
      }
    });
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
          headers: { "Content-Type": "application/json" },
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
    setInviteStatus({
      kind: "default",
      title: `Sending Bouncer invitation to ${email}…`,
    });

    await trackRequest(async () => {
      try {
        const res = await fetch("/api/console/orgs/invitations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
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
          { method: "DELETE" },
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
      detail: "Generating prefix-routed flg_ credential in OrgDO.",
    });

    await trackRequest(async () => {
      try {
        const res = await fetch("/api/console/api-keys", { method: "POST" });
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
      title: `Registering "${trimmed}" in Bouncer…`,
      detail: "Creating static confidential client and minting ML-DSA-65 at+jwt bearer token.",
    });

    await trackRequest(async () => {
      try {
        const res = await fetch("/api/console/agents", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: trimmed, kind: "coding", scopes: ["*"] }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const msg = formatApiError(data, res.status);
          setAgentStatus({
            kind: "destructive",
            title: "Failed to register agent in Bouncer",
            detail: msg,
          });
          toastManager.add({
            title: "Agent registration failed",
            description: msg,
            type: "error",
          });
          return;
        }
        const created = data as {
          clientId: string;
          clientSecret: string;
          name: string;
          kind: "coding" | "runtime";
          scopes: string[];
          orgId?: string;
          accessToken: string;
          expiresIn: number;
          resource: string;
          tokenEndpoint: string;
        };
        sessionSecretsRef.current.set(created.clientId, created.clientSecret);
        const detail = [
          `Bearer Token (${created.expiresIn}s):`,
          created.accessToken,
          "",
          `client_id=${created.clientId}`,
          `client_secret=${created.clientSecret}`,
          `token_endpoint=${created.tokenEndpoint}`,
          `resource=${created.resource}`,
        ].join("\n");

        setAgentStatus({
          kind: "success",
          title: `Registered "${trimmed}" in Bouncer & minted bearer token`,
          detail,
          copyValue: created.accessToken,
          copyLabel: "Copy Token",
        });
        setAgentName("");
        setAgents((prev) => [
          ...prev,
          {
            client_id: created.clientId,
            client_name: created.name || trimmed,
            client_type: "confidential",
            org_id: created.orgId ?? null,
            scopes: created.scopes,
            scope: created.scopes.join(" "),
            agent_name: created.name || trimmed,
            agent_kind: created.kind,
          },
        ]);
        setNewAgentIds((prev) => new Set(prev).add(created.clientId));
        toastManager.add({
          title: `Agent "${trimmed}" registered in Bouncer`,
          type: "success",
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Network error";
        setAgentStatus({ kind: "destructive", title: "Failed to register agent", detail: msg });
        toastManager.add({ title: "Network error", description: msg, type: "error" });
      } finally {
        setCreatingAgent(false);
      }
    });
  }

  async function handleMintToken(clientId: string) {
    if (mintingClientId) return;
    const cachedSecret = sessionSecretsRef.current.get(clientId);
    setMintingClientId(clientId);
    setAgentTokenStatus({
      kind: "default",
      title: cachedSecret
        ? `Minting ML-DSA-65 bearer token for ${clientId}…`
        : `Rotating client secret in Bouncer & minting bearer token for ${clientId}…`,
      detail: "Calling Bouncer /oauth/token with RFC 8707 resource binding.",
    });

    await trackRequest(async () => {
      try {
        const res = await fetch(
          `/api/console/agents/${encodeURIComponent(clientId)}/token`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(
              cachedSecret ? { clientSecret: cachedSecret } : { rotate: true },
            ),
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
          toastManager.add({ title: "Failed to mint token", description: msg, type: "error" });
          return;
        }
        const minted = data as {
          clientId: string;
          clientSecret?: string;
          accessToken: string;
          expiresIn: number;
          resource: string;
          tokenEndpoint: string;
          rotated: boolean;
        };
        if (minted.clientSecret) {
          sessionSecretsRef.current.set(clientId, minted.clientSecret);
        }
        const detail = [
          `Bearer Token (${minted.expiresIn}s):`,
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
        toastManager.add({
          title: `Bearer token minted for ${clientId}`,
          type: "success",
        });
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
          { method: "DELETE" },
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

  const showDatabases = activeTab === "overview" || activeTab === "databases";
  const selectedTemplate = templates.find((t) => templateId(t) === dbTemplate) ?? null;
  const showOrg = activeTab === "org";
  const showKeys = activeTab === "overview" || activeTab === "keys";
  const showAgents = activeTab === "overview" || activeTab === "agents";

  return (
    <div className="min-h-screen">
      {isBusy && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

      <div className="mx-auto max-w-5xl px-4 pt-6 pb-20 sm:px-5 sm:pt-7">
        {/* Header */}
        <header className="mb-7 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-5 sm:gap-4">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <span className="text-xl" aria-hidden="true">
              🦩
            </span>
            <h1 className="text-lg font-bold tracking-tight">Flamingo Console</h1>
            <button
              type="button"
              onClick={() => setActiveTab("org")}
              title="Manage Organization & Members"
              className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-primary/35 bg-primary/15 px-2.5 py-0.5 text-xs font-medium text-pink-200 transition-colors hover:bg-primary/25"
            >
              <Building2 className="size-3 shrink-0" />
              <span className="truncate">{initialOverview.name}</span>
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
            <span className="max-w-[200px] truncate text-sm text-muted-foreground">
              {session.name ?? session.username ?? session.bouncerSub}
            </span>
            <Button variant="outline" size="sm" render={<Link to="/docs" />}>
              <BookOpen className="size-3.5" />
              <span>Docs</span>
            </Button>
            <Button variant="outline" size="sm" render={<a href="/llms.txt" />}>
              <span>llms.txt</span>
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={signingOut}
              render={
                <a href="/auth/logout" onClick={() => setSigningOut(true)} />
              }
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
        </header>

        {/* Identity + Quota / MCP Top Row */}
        <div className="mb-6 grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Shield className="size-4 text-primary" />
                Organization &amp; Identity
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-1.5 text-sm text-muted-foreground">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 break-all">
                  Org ID:{" "}
                  <code className="font-mono text-xs text-foreground">
                    {initialOverview.orgId}
                  </code>
                </span>
                <CopyButton value={initialOverview.orgId} label="Copy" />
              </div>
              {session.orgName && (
                <div className="break-words">
                  Bouncer Org: <strong className="text-foreground">{session.orgName}</strong>{" "}
                  {session.bouncerOrgId && (
                    <code className="font-mono text-xs break-all text-muted-foreground">
                      ({session.bouncerOrgId})
                    </code>
                  )}
                </div>
              )}
              <div className="break-all">
                User ID:{" "}
                <code className="font-mono text-xs text-foreground">{session.userId}</code>
              </div>
              <div className="break-all">
                Bouncer Sub:{" "}
                <code className="font-mono text-xs text-foreground">{session.bouncerSub}</code>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <span>Roles:</span>
                {session.roles.map((r) => (
                  <Badge key={r} variant="secondary" className="font-mono text-[11px]">
                    {r}
                  </Badge>
                ))}
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Sparkles className="size-4 text-primary" />
                Quota &amp; MCP
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm text-muted-foreground">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span>
                    Ops Used:{" "}
                    <strong className="text-foreground">
                      {initialOverview.quota.opsUsed.toLocaleString()}
                    </strong>{" "}
                    / {initialOverview.quota.opsLimit.toLocaleString()}
                  </span>
                  <span className="font-mono">{quotaPct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-all"
                    style={{ width: `${Math.max(quotaPct, 2)}%` }}
                  />
                </div>
              </div>

              <div className="space-y-1.5 pt-1">
                <div className="truncate text-xs">
                  MCP URL:{" "}
                  <code className="font-mono text-foreground">{origin}/mcp</code>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <CopyButton value={`${origin}/mcp`} label="Copy URL" />
                  <CopyButton
                    value={`claude mcp add --transport http flamingo ${origin}/mcp`}
                    label="Copy Claude Cmd"
                  />
                </div>
              </div>
              <div className="text-xs break-words">
                MCP Auth: <strong className="text-foreground">Bouncer OAuth 2.1</strong> (DCR,
                CIMD &amp; static clients via{" "}
                <code className="font-mono break-all text-foreground">{bouncerIssuer}</code>)
              </div>
              <div className="text-xs break-all">
                RPC URL: <code className="font-mono text-foreground">{origin}/rpc</code>
              </div>
              <div className="pt-0.5 text-xs">
                <a
                  href="/auth/me"
                  className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline"
                >
                  Inspect /auth/me JSON
                  <ExternalLink className="size-3" />
                </a>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Navigation Filter Tabs (Base UI) */}
        <Tabs
          value={activeTab}
          onValueChange={(v) => setActiveTab(v as ConsoleTab)}
          className="mb-5"
        >
          <TabsList className="flex-wrap">
            <TabsTrigger value="overview">All</TabsTrigger>
            <TabsTrigger value="databases">
              <Database className="size-3.5" />
              Databases ({databases.length})
            </TabsTrigger>
            <TabsTrigger value="org">
              <Building2 className="size-3.5" />
              Organization ({orgs.length})
            </TabsTrigger>
            <TabsTrigger value="agents">
              <Bot className="size-3.5" />
              Agents ({agents.length})
            </TabsTrigger>
            <TabsTrigger value="keys">
              <KeyRound className="size-3.5" />
              API Keys
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="space-y-5">
          {/* Organization Management Tab */}
          {showOrg && (
            <div className="space-y-5">
              {/* Switch & Create Organizations */}
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    <Building2 className="size-4 text-primary" />
                    Organizations (via Bouncer)
                  </CardTitle>
                  <CardDescription>
                    Every shared Bouncer organization gets its own isolated Flamingo{" "}
                    <code className="font-mono text-xs">OrgDO</code> workspace, databases, and
                    coworker access.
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
                            You&apos;re currently in a personal workspace. Create an organization
                            above to invite coworkers and share databases.
                          </TableCell>
                        </TableRow>
                      ) : (
                        orgs.map((org) => {
                          const isCurrent = org.id === session.bouncerOrgId;
                          const isSwitching = switchingOrgId === org.id;
                          return (
                            <TableRow key={org.id}>
                              <TableCell>
                                <div className="font-semibold text-foreground">{org.name}</div>
                                <code className="font-mono text-xs text-muted-foreground">
                                  {org.id}
                                </code>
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
                                {isCurrent ? (
                                  <span className="text-xs text-muted-foreground">Current org</span>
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
                              </TableCell>
                            </TableRow>
                          );
                        })
                      )}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>

              {/* Invite Coworkers & Members */}
              <div className="grid gap-4 md:grid-cols-2">
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <UserPlus className="size-4 text-primary" />
                      Invite Coworker
                    </CardTitle>
                    <CardDescription>
                      Send a Bouncer invitation email and get a one-click invite link for{" "}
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
                    <CardDescription>
                      Active members in this Bouncer organization (pairwise IDs for privacy).
                    </CardDescription>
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
                                <code className="font-mono text-xs">
                                  {m.user_sub ?? m.id}
                                </code>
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
              </div>

              {/* Organization Styling */}
              {initialOrgTheme && (
                <OrgThemeCard
                  orgName={session.orgName ?? initialOverview.name}
                  isOrgAdmin={session.roles.includes("admin")}
                  initialTheme={initialOrgTheme}
                />
              )}

              {/* Pending Invitations */}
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
            </div>
          )}

          {/* Databases Card */}
          {showDatabases && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Database className="size-4 text-primary" />
                  Databases
                </CardTitle>
                <CardDescription>
                  Each database runs in its own SQLite Durable Object with hosted{" "}
                  <code className="font-mono text-xs">flamingo:pages</code> and live presence.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <form
                  onSubmit={handleCreateDatabase}
                  className="flex flex-wrap items-center gap-2.5"
                >
                  <Input
                    value={dbName}
                    onChange={(e) => setDbName(e.target.value)}
                    placeholder={selectedTemplate?.title ?? "my-app-db"}
                    aria-label="Database name"
                    required={!selectedTemplate}
                    disabled={creatingDb}
                    className="w-full sm:max-w-xs"
                  />
                  {templates.length > 0 && (
                    <select
                      aria-label="Start from"
                      value={dbTemplate}
                      onChange={(e) => setDbTemplate(e.target.value)}
                      disabled={creatingDb}
                      className="h-9 w-full max-w-full rounded-lg border border-input bg-background/80 px-2.5 text-base text-foreground sm:w-auto sm:max-w-xs sm:text-sm"
                    >
                      <option value="">Empty database</option>
                      {templates.map((t) => (
                        <option key={templateId(t)} value={templateId(t)}>
                          Template: {t.title}
                        </option>
                      ))}
                    </select>
                  )}
                  <Button type="submit" disabled={creatingDb}>
                    {creatingDb ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        <span>Creating…</span>
                      </>
                    ) : (
                      <>
                        <Plus className="size-4" />
                        <span>Create Database</span>
                      </>
                    )}
                  </Button>
                </form>

                {selectedTemplate?.description && (
                  <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                    <LayoutTemplate className="mt-0.5 size-3 shrink-0" />
                    <span>{selectedTemplate.description}</span>
                  </p>
                )}

                {dbStatus && <StatusBannerAlert banner={dbStatus} />}

                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Database</TableHead>
                      <TableHead>Created</TableHead>
                      <TableHead>Inspector &amp; Site</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {databases.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={3} className="text-muted-foreground">
                          No databases yet. Create one above — you automatically get the
                          database-scoped <code className="font-mono text-xs">owner</code> and{" "}
                          <code className="font-mono text-xs">developer</code> roles.
                        </TableCell>
                      </TableRow>
                    ) : (
                      databases.map((db) => (
                        <TableRow
                          key={db.id}
                          className={
                            newDbIds.has(db.id) ? "bg-emerald-500/8 transition-colors" : undefined
                          }
                        >
                          <TableCell>
                            <Link
                              to="/databases/$databaseId"
                              params={{ databaseId: db.id }}
                              className="font-semibold text-foreground underline-offset-4 hover:text-primary hover:underline"
                            >
                              {db.name}
                            </Link>
                            {ownTemplateIds.has(db.id) && (
                              <Badge variant="secondary" className="ml-2">
                                <LayoutTemplate className="size-3" />
                                Template
                              </Badge>
                            )}
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                              <code className="font-mono text-xs text-muted-foreground">
                                {db.id}
                              </code>
                              <CopyButton value={db.id} label="Copy ID" />
                            </div>
                          </TableCell>
                          <TableCell>
                            <code className="font-mono text-xs text-muted-foreground">
                              {db.createdAt.slice(0, 10)}
                            </code>
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                size="xs"
                                variant="secondary"
                                render={
                                  <Link
                                    to="/databases/$databaseId"
                                    params={{ databaseId: db.id }}
                                  />
                                }
                              >
                                <Search className="size-3" />
                                <span>Inspect</span>
                              </Button>
                              <a
                                href={`/sites/${initialOverview.orgId}/${db.id}/`}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 font-mono text-xs text-primary underline-offset-4 hover:underline"
                              >
                                <span>Live Site</span>
                                <ExternalLink className="size-3 shrink-0" />
                              </a>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))
                    )}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}

          {/* Credentials & Agent Registration Row */}
          {(showKeys || showAgents) && (
            <div className="grid gap-4 md:grid-cols-2">
              {showKeys && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <KeyRound className="size-4 text-primary" />
                      Issue API Key
                    </CardTitle>
                    <CardDescription>
                      Mint a prefix-routed key (
                      <code className="font-mono text-xs">flg_...</code>) for{" "}
                      <code className="font-mono text-xs">@flamingo/client</code> or{" "}
                      <code className="font-mono text-xs">@flamingo/cli</code>.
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

              {showAgents && (
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Bot className="size-4 text-primary" />
                      Register Agent (via Bouncer)
                    </CardTitle>
                    <CardDescription>
                      Creates a confidential OAuth 2.1 client in{" "}
                      <code className="font-mono text-xs">{bouncerIssuer}</code> and immediately
                      mints a Post-Quantum ML-DSA-65 <code className="font-mono text-xs">at+jwt</code> bearer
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
              )}
            </div>
          )}

          {/* Registered Agents Table */}
          {showAgents && (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <Bot className="size-4 text-primary" />
                  Registered Agents (Bouncer OAuth Clients)
                </CardTitle>
                <CardDescription>
                  Manage confidential static clients in Bouncer, mint fresh ML-DSA-65 MCP bearer
                  tokens, or revoke access.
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
                            "No Bouncer static agent clients registered yet. Register one above to get OAuth 2.1 credentials & an instant bearer token."}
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
                              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <code className="font-mono text-xs text-muted-foreground">
                                  {client.client_id}
                                </code>
                                <CopyButton value={client.client_id} label="Copy ID" />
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
          )}
        </div>
      </div>

      {/* Base UI Confirmation Dialog for Agent Revocation */}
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
              render={
                <Button variant="outline" disabled={revokingClientId !== null} />
              }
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
