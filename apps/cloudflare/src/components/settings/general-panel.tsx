import { useEffect, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeftRight, Building2, Loader2, Plus, Shield } from "lucide-react";
import type { OrgDefaultSiteAccess } from "@flamingo/protocol";
import type {
  BouncerOrgInvitationItem,
  BouncerOrgItem,
  BouncerOrgMemberItem,
} from "@/bouncer.ts";
import type { PublicSessionUser } from "@/server/console-fns.ts";
import { OrgRenameButton } from "@/components/org-rename-button";
import { SuperadminOrgsCard } from "@/components/superadmin-orgs-card";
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
import { OrgMembersPanel } from "./org-members-panel";
import { sessionRefreshSettled } from "@/lib/session-refresh.ts";
import { buildSessionHeaders } from "./status-banner";
import { withCleanup } from "@/lib/pending.ts";

const DEFAULT_DB_ACCESS_OPTIONS: ReadonlyArray<{
  value: OrgDefaultSiteAccess;
  label: string;
}> = [
  { value: "none", label: "None — no automatic site role" },
  { value: "viewer", label: "Viewer — grant 'viewer' role to all org members" },
  { value: "editor", label: "Editor — grant 'editor' role to all org members" },
];

function labelForDefaultDbAccess(level: OrgDefaultSiteAccess): string {
  return (
    DEFAULT_DB_ACCESS_OPTIONS.find((opt) => opt.value === level)?.label ??
    "None — no automatic site role"
  );
}

async function switchOrganization(organizationId: string): Promise<Response> {
  await sessionRefreshSettled();
  return fetch("/auth/switch-org", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ organization_id: organizationId }),
  });
}

export interface GeneralPanelProps {
  orgName: string;
  session: PublicSessionUser;
  canManageOrgs?: boolean;
  initialOrgs: BouncerOrgItem[];
  initialMembers: BouncerOrgMemberItem[];
  initialInvitations: BouncerOrgInvitationItem[];
  initialDefaultDbAccess?: OrgDefaultSiteAccess;
  trackRequest: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function GeneralPanel({
  orgName,
  session,
  canManageOrgs = true,
  initialOrgs,
  initialMembers,
  initialInvitations,
  initialDefaultDbAccess,
  trackRequest,
}: GeneralPanelProps) {
  const [orgs, setOrgs] = useState(initialOrgs);
  useEffect(() => {
    setOrgs(initialOrgs);
  }, [initialOrgs]);

  const [newOrgName, setNewOrgName] = useState("");
  const [creatingOrg, setCreatingOrg] = useState(false);
  const [switchingOrgId, setSwitchingOrgId] = useState<string | null>(null);
  const [defaultDbAccess, setDefaultDbAccess] = useState<OrgDefaultSiteAccess>(
    initialDefaultDbAccess ?? "none",
  );
  const [loadingDefaultAccess, setLoadingDefaultAccess] = useState(
    initialDefaultDbAccess === undefined,
  );
  const [savingDefaultAccess, setSavingDefaultAccess] = useState(false);

  const sessionHeaders = buildSessionHeaders(session.sessionId);
  const isOrgAdmin = session.roles.includes("admin") || session.superadmin;

  useEffect(() => {
    if (initialDefaultDbAccess !== undefined) {
      setDefaultDbAccess(initialDefaultDbAccess);
      setLoadingDefaultAccess(false);
      return;
    }
    let cancelled = false;
    setLoadingDefaultAccess(true);
    fetch("/api/console/org/default-access", {
      headers: buildSessionHeaders(session.sessionId),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data || typeof data !== "object") return;
        const level = (data as { defaultSiteAccess?: OrgDefaultSiteAccess }).defaultSiteAccess;
        if (level === "none" || level === "viewer" || level === "editor") {
          setDefaultDbAccess(level);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingDefaultAccess(false);
      });
    return () => {
      cancelled = true;
    };
  }, [initialDefaultDbAccess, session.orgId, session.sessionId]);

  async function handleDefaultDbAccessChange(nextValue: string) {
    if (savingDefaultAccess || !isOrgAdmin) return;
    if (nextValue !== "none" && nextValue !== "viewer" && nextValue !== "editor") return;
    const previous = defaultDbAccess;
    setDefaultDbAccess(nextValue);
    setSavingDefaultAccess(true);
    await trackRequest(async () => {
      await withCleanup(async () => {
        try {
          const res = await fetch("/api/console/org/default-access", {
            method: "PUT",
            headers: { "Content-Type": "application/json", ...sessionHeaders },
            body: JSON.stringify({ defaultSiteAccess: nextValue }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            setDefaultDbAccess(previous);
            toastManager.add({
              title: "Failed to update default site access",
              description: formatApiError(data, res.status),
              type: "error",
            });
            return;
          }
          toastManager.add({
            title: "Updated default site access",
            description: labelForDefaultDbAccess(nextValue),
            type: "success",
          });
        } catch (err) {
          setDefaultDbAccess(previous);
          toastManager.add({
            title: "Network error",
            description: err instanceof Error ? err.message : "Failed to update default access",
            type: "error",
          });
        }
      }, () => {
        setSavingDefaultAccess(false);
      });
    });
  }

  async function handleCreateOrg(e: FormEvent) {
    e.preventDefault();
    const trimmed = newOrgName.trim();
    if (!trimmed || creatingOrg) return;
    setCreatingOrg(true);

    await trackRequest(async () => {
      await withCleanup(async () => {
        try {
          const res = await fetch("/api/console/orgs", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...sessionHeaders },
            body: JSON.stringify({ name: trimmed }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            const msg = formatApiError(data, res.status);
            toastManager.add({
              title: "Failed to create organization",
              description: msg,
              type: "error",
            });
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
        }
      }, () => {
        setCreatingOrg(false);
      });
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

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="size-4 text-primary" />
            Default Site Access
          </CardTitle>
          <CardDescription>
            Baseline role granted to all non-guest members of {orgName} on every site in this
            organization. Folder and per-site grants add on top of this default.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {isOrgAdmin ? (
            <div className="flex flex-wrap items-center gap-3">
              <SelectField
                aria-label="Default site access for organization members"
                className="w-full sm:max-w-sm"
                value={defaultDbAccess}
                onValueChange={(next) => void handleDefaultDbAccessChange(next)}
                disabled={loadingDefaultAccess || savingDefaultAccess}
                options={DEFAULT_DB_ACCESS_OPTIONS}
              />
              {(loadingDefaultAccess || savingDefaultAccess) && (
                <Loader2 className="size-4 animate-spin text-muted-foreground" />
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary" className="text-xs">
                {loadingDefaultAccess ? "Loading…" : labelForDefaultDbAccess(defaultDbAccess)}
              </Badge>
              <span className="text-xs text-muted-foreground">
                Only organization admins can change default site access.
              </span>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            Automatic roles appear in{" "}
            <code className="font-mono text-[11px]">request.auth.token.flamingo.roles</code> for
            your Security Rules. Site management always requires the{" "}
            <code className="font-mono text-[11px]">owner</code> role (or org admin). External
            guests and temporary accounts never inherit default organization access.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>API connections</CardTitle>
          <CardDescription>
            Manage shared service keys, OAuth applications and access to your provider accounts.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            variant="outline"
            render={<Link to="/console/settings/$section" params={{ section: "connections" }} />}
          >
            Manage API connections
          </Button>
        </CardContent>
      </Card>

      {canManageOrgs && (
        <>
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
                        You&apos;re in a personal workspace. Create an organization above to invite
                        coworkers and share sites.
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
                            <code className="font-mono text-xs text-muted-foreground">{org.id}</code>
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
                                <Badge key={r} variant="secondary" className="font-mono text-[10px]">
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

          <OrgMembersPanel
            orgName={orgName}
            session={session}
            initialMembers={initialMembers}
            initialInvitations={initialInvitations}
            trackRequest={trackRequest}
          />

          {session.superadmin && <SuperadminOrgsCard />}
        </>
      )}
    </>
  );
}
