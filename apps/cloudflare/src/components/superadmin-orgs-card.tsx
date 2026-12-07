import { useEffect, useState, type FormEvent } from "react";
import {
  ArrowLeftRight,
  Globe,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  UserCheck,
  Users,
} from "lucide-react";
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

interface SuperadminOrgItem {
  id: string;
  flamingoOrgId: string;
  name: string;
  slug: string;
  domains: string[];
  auto_join_domains: boolean;
  auto_domain_org: boolean;
}

interface SuperadminMemberItem {
  id: string;
  user_sub: string | null;
  flamingoUserId: string | null;
  displayName: string | null;
  status: string;
  role: string;
  roles: string[];
  created_at: number;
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

function parseDomainsCsv(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ""))
    .filter(Boolean);
}

/** Build a Bouncer-native `/auth/impersonate` link (`@bouncer/client`'s `impersonationPath` shape). */
function bouncerImpersonateHref(options: {
  sub?: string;
  organizationId?: string;
  returnTo?: string;
}): string {
  const params = new URLSearchParams();
  if (options.sub) params.set("sub", options.sub);
  if (options.organizationId) params.set("organization_id", options.organizationId);
  if (options.returnTo) params.set("return_to", options.returnTo);
  const query = params.toString();
  return `/auth/impersonate${query ? `?${query}` : ""}`;
}

/**
 * Superadmin-only card for managing auto-join email domains, entering any organization,
 * and starting Bouncer-native admin impersonation for any user.
 */
export function SuperadminOrgsCard() {
  const [orgs, setOrgs] = useState<SuperadminOrgItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [createName, setCreateName] = useState("");
  const [createDomains, setCreateDomains] = useState("");
  const [createAutoJoin, setCreateAutoJoin] = useState(true);
  const [creating, setCreating] = useState(false);

  const [editTarget, setEditTarget] = useState<SuperadminOrgItem | null>(null);
  const [editName, setEditName] = useState("");
  const [editDomains, setEditDomains] = useState("");
  const [editAutoJoin, setEditAutoJoin] = useState(true);
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<SuperadminOrgItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [membersOrg, setMembersOrg] = useState<SuperadminOrgItem | null>(null);
  const [members, setMembers] = useState<SuperadminMemberItem[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [membersError, setMembersError] = useState<string | null>(null);

  async function loadOrgs() {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch("/v1/superadmin/bouncer/orgs");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(formatApiError(data, res.status));
        return;
      }
      setOrgs((data as { orgs: SuperadminOrgItem[] }).orgs ?? []);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to load organizations.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadOrgs();
  }, []);

  function openEdit(org: SuperadminOrgItem) {
    setEditTarget(org);
    setEditName(org.name);
    setEditDomains(org.domains.join(", "));
    setEditAutoJoin(org.auto_join_domains || (!org.auto_domain_org && org.domains.length === 0));
  }

  async function openMembers(org: SuperadminOrgItem) {
    setMembersOrg(org);
    setMembers([]);
    setMembersError(null);
    setLoadingMembers(true);
    try {
      const res = await fetch(
        `/v1/superadmin/bouncer/orgs/${encodeURIComponent(org.id)}/members`,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMembersError(formatApiError(data, res.status));
        return;
      }
      setMembers((data as { members: SuperadminMemberItem[] }).members ?? []);
    } catch (err) {
      setMembersError(err instanceof Error ? err.message : "Failed to load members.");
    } finally {
      setLoadingMembers(false);
    }
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    const name = createName.trim();
    if (!name || creating) return;
    setCreating(true);
    try {
      const domains = parseDomainsCsv(createDomains);
      const res = await fetch("/v1/superadmin/bouncer/orgs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          ...(domains.length > 0 ? { domains, auto_join_domains: createAutoJoin } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({
          title: "Failed to create organization",
          description: formatApiError(data, res.status),
          type: "error",
        });
        return;
      }
      const created = (data as { organization: SuperadminOrgItem }).organization;
      setOrgs((prev) => [...prev, created]);
      setCreateName("");
      setCreateDomains("");
      setCreateAutoJoin(true);
      toastManager.add({
        title: `Created "${created.name}"`,
        description:
          created.domains.length > 0
            ? `Auto-join domains: ${created.domains.join(", ")}`
            : undefined,
        type: "success",
      });
    } finally {
      setCreating(false);
    }
  }

  async function handleSaveEdit(e: FormEvent) {
    e.preventDefault();
    if (!editTarget || saving) return;
    const name = editName.trim();
    if (!name) return;
    setSaving(true);
    try {
      const domains = parseDomainsCsv(editDomains);
      const preserveHiddenAutoDomain =
        editTarget.auto_domain_org && editTarget.domains.length === 0 && domains.length === 0;
      const patchPayload = preserveHiddenAutoDomain
        ? {
            name,
            auto_join_domains: editAutoJoin,
          }
        : {
            name,
            domains,
            auto_join_domains: domains.length > 0 ? editAutoJoin : false,
          };
      const res = await fetch(
        `/v1/superadmin/bouncer/orgs/${encodeURIComponent(editTarget.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patchPayload),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({
          title: "Failed to update organization",
          description: formatApiError(data, res.status),
          type: "error",
        });
        return;
      }
      const updated = (data as { organization: SuperadminOrgItem }).organization;
      setOrgs((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
      setEditTarget(null);
      toastManager.add({
        title: `Updated "${updated.name}"`,
        description:
          updated.domains.length > 0 && updated.auto_join_domains
            ? `Auto-join enabled for ${updated.domains.join(", ")}`
            : "Domain auto-join settings saved.",
        type: "success",
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      const res = await fetch(
        `/v1/superadmin/bouncer/orgs/${encodeURIComponent(deleteTarget.id)}`,
        { method: "DELETE" },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toastManager.add({
          title: "Failed to delete organization",
          description: formatApiError(data, res.status),
          type: "error",
        });
        return;
      }
      setOrgs((prev) => prev.filter((o) => o.id !== deleteTarget.id));
      toastManager.add({
        title: `Deleted "${deleteTarget.name}"`,
        type: "success",
      });
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="flex items-center gap-2">
              <Shield className="size-4 text-primary" />
              All Organizations &amp; Impersonation
              <Badge variant="outline" className="text-[10px]">
                Superadmin
              </Badge>
            </CardTitle>
            <CardDescription>
              Manage Bouncer email-domain auto-join rules, enter any organization, or impersonate
              any user via Bouncer confirmation.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="xs"
              variant="outline"
              render={<a href={bouncerImpersonateHref({ returnTo: "/" })} />}
            >
              <UserCheck className="size-3" />
              <span>Pick User on Bouncer</span>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={loading}
              onClick={() => void loadOrgs()}
            >
              <RefreshCw className={`size-3 ${loading ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <form onSubmit={handleCreate} className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              placeholder="Org name (e.g. LangChain)"
              required
              disabled={creating}
              className="min-w-0 flex-1 basis-40"
            />
            <Input
              value={createDomains}
              onChange={(e) => setCreateDomains(e.target.value)}
              placeholder="Domains (e.g. langchain.dev)"
              disabled={creating}
              className="min-w-0 flex-1 basis-48"
            />
            <Button type="submit" disabled={creating}>
              {creating ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Creating…</span>
                </>
              ) : (
                <>
                  <Plus className="size-4" />
                  <span>Add Org</span>
                </>
              )}
            </Button>
          </div>
          <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={createAutoJoin}
              onChange={(e) => setCreateAutoJoin(e.target.checked)}
              disabled={creating}
              className="rounded border-input"
            />
            <span>Auto-join users with matching verified email domains</span>
          </label>
        </form>

        {loadError && <div className="text-xs text-destructive">{loadError}</div>}

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Organization</TableHead>
              <TableHead>Auto-Join Domains</TableHead>
              <TableHead>Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && orgs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={3} className="text-muted-foreground">
                  Loading organizations…
                </TableCell>
              </TableRow>
            ) : orgs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={3} className="text-muted-foreground">
                  No Bouncer organizations yet.
                </TableCell>
              </TableRow>
            ) : (
              orgs.map((org) => (
                <TableRow key={org.id}>
                  <TableCell>
                    <div className="font-semibold text-foreground">{org.name}</div>
                    <code className="font-mono text-xs text-muted-foreground">{org.id}</code>
                  </TableCell>
                  <TableCell>
                    {org.domains.length === 0 && !org.auto_domain_org ? (
                      <span className="text-xs text-muted-foreground">None</span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1">
                        {org.auto_domain_org && (
                          <Badge variant="outline" className="text-[10px]">
                            Auto-domain
                          </Badge>
                        )}
                        {org.domains.map((d) => (
                          <Badge
                            key={d}
                            variant={org.auto_join_domains ? "success" : "secondary"}
                            className="font-mono text-[10px]"
                          >
                            <Globe className="mr-1 size-2.5" />
                            {d}
                          </Badge>
                        ))}
                        {org.domains.length > 0 && !org.auto_join_domains && (
                          <span className="text-[10px] text-muted-foreground">
                            (auto-join off)
                          </span>
                        )}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="outline"
                        render={
                          <a
                            href={bouncerImpersonateHref({
                              organizationId: org.id,
                              returnTo: "/",
                            })}
                          />
                        }
                      >
                        <ArrowLeftRight className="size-3" />
                        <span>Enter</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => void openMembers(org)}
                      >
                        <Users className="size-3" />
                        <span>Users</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => openEdit(org)}
                      >
                        <Pencil className="size-3" />
                        <span>Edit</span>
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        className="text-destructive hover:text-destructive"
                        onClick={() => setDeleteTarget(org)}
                      >
                        <span>Delete</span>
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </CardContent>

      {/* Edit org name & domains dialog */}
      <Dialog open={editTarget !== null} onOpenChange={(open) => !open && setEditTarget(null)}>
        <DialogContent>
          <form onSubmit={handleSaveEdit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>Edit Organization</DialogTitle>
              <DialogDescription>
                Configure display name and verified email domains that automatically join this
                organization on sign-in.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">Name</label>
                <Input
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  required
                  disabled={saving}
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground">
                  Domains (comma-separated)
                </label>
                <Input
                  value={editDomains}
                  onChange={(e) => setEditDomains(e.target.value)}
                  placeholder="langchain.dev"
                  disabled={saving}
                />
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={editAutoJoin}
                  onChange={(e) => setEditAutoJoin(e.target.checked)}
                  disabled={saving}
                  className="rounded border-input"
                />
                <span>Auto-join anyone signing in from these domains</span>
              </label>
            </div>
            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
                Cancel
              </DialogClose>
              <Button type="submit" disabled={saving}>
                {saving ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>Saving…</span>
                  </>
                ) : (
                  <span>Save</span>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete org confirmation dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && !deleting && setDeleteTarget(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Organization</DialogTitle>
            <DialogDescription>
              Delete <strong>{deleteTarget?.name}</strong> ({deleteTarget?.id}) from Bouncer?
              Members will lose access to this organization in Bouncer.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={deleting} />}>
              Cancel
            </DialogClose>
            <Button
              type="button"
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
            >
              {deleting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Deleting…</span>
                </>
              ) : (
                <span>Delete</span>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Members & Impersonation dialog */}
      <Dialog open={membersOrg !== null} onOpenChange={(open) => !open && setMembersOrg(null)}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Impersonate User in {membersOrg?.name}</DialogTitle>
            <DialogDescription>
              Opens Bouncer confirmation to act as any member with their exact identity, roles, and
              Security Rules.
            </DialogDescription>
          </DialogHeader>
          {membersError && <div className="text-xs text-destructive">{membersError}</div>}
          {loadingMembers ? (
            <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>Loading members…</span>
            </div>
          ) : members.length === 0 ? (
            <div className="py-4 text-sm text-muted-foreground">
              No members found in this organization.
            </div>
          ) : (
            <div className="max-h-80 overflow-y-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>User</TableHead>
                    <TableHead>Roles</TableHead>
                    <TableHead>Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {members.map((m) => (
                    <TableRow key={m.id}>
                      <TableCell>
                        <div className="font-medium text-foreground">
                          {m.displayName ?? m.user_sub ?? m.id}
                        </div>
                        {m.user_sub && (
                          <code className="font-mono text-[11px] text-muted-foreground">
                            {m.user_sub}
                          </code>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {m.roles.map((r) => (
                            <Badge key={r} variant="secondary" className="font-mono text-[10px]">
                              {r}
                            </Badge>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell>
                        {m.user_sub && membersOrg ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="outline"
                              render={
                                <a
                                  href={bouncerImpersonateHref({
                                    sub: m.user_sub,
                                    organizationId: membersOrg.id,
                                    returnTo: "/",
                                  })}
                                />
                              }
                            >
                              <UserCheck className="size-3" />
                              <span>Impersonate</span>
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              render={
                                <a
                                  href={bouncerImpersonateHref({
                                    sub: m.user_sub,
                                    returnTo: "/",
                                  })}
                                />
                              }
                            >
                              <span>Personal</span>
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">Pending</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>Close</DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
