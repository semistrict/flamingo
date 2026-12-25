import { useEffect, useRef, useState, type FormEvent } from "react";
import { Loader2, Plus, Shield, UserCheck } from "lucide-react";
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
import { toastManager } from "@/components/ui/toast";
import { DeleteOrgDialog, EditOrgDialog } from "./superadmin/superadmin-org-dialogs";
import { OrgMembersDialog } from "./superadmin/superadmin-org-members-dialog";
import {
  bouncerImpersonateHref,
  formatApiError,
  parseDomainsCsv,
  type SuperadminMemberItem,
  type SuperadminOrgItem,
} from "./superadmin/superadmin-orgs-shared";
import { SuperadminOrgsTable } from "./superadmin/superadmin-orgs-table";
import { whilePending, withCleanup } from "@/lib/pending.ts";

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
  const [deleteTarget, setDeleteTarget] = useState<SuperadminOrgItem | null>(null);

  const [membersOrg, setMembersOrg] = useState<SuperadminOrgItem | null>(null);
  const [members, setMembers] = useState<SuperadminMemberItem[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [membersError, setMembersError] = useState<string | null>(null);

  const inFlightRef = useRef(false);

  const loadOrgs = async (opts?: { silent?: boolean }) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    if (!opts?.silent) setLoading(true);
    setLoadError(null);
    await withCleanup(async () => {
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
      }
    }, () => {
      inFlightRef.current = false;
      setLoading(false);
    });
  };

  useEffect(() => {
    void loadOrgs();
  }, [loadOrgs]);

  useEffect(() => {
    const refreshSilently = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      void loadOrgs({ silent: true });
    };
    window.addEventListener("focus", refreshSilently);
    document.addEventListener("visibilitychange", refreshSilently);
    return () => {
      window.removeEventListener("focus", refreshSilently);
      document.removeEventListener("visibilitychange", refreshSilently);
    };
  }, [loadOrgs]);

  async function openMembers(org: SuperadminOrgItem) {
    setMembersOrg(org);
    setMembers([]);
    setMembersError(null);
    await whilePending(setLoadingMembers, async () => {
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
      }
    });
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    const name = createName.trim();
    if (!name || creating) return;
    await whilePending(setCreating, async () => {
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
      void loadOrgs({ silent: true });
    });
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
              render={<a href={bouncerImpersonateHref({ returnTo: "/console" })} />}
            >
              <UserCheck className="size-3" />
              <span>Pick User on Bouncer</span>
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

        <SuperadminOrgsTable
          orgs={orgs}
          loading={loading}
          onOpenMembers={(org) => void openMembers(org)}
          onOpenEdit={setEditTarget}
          onDelete={setDeleteTarget}
        />
      </CardContent>

      <EditOrgDialog
        org={editTarget}
        onClose={() => setEditTarget(null)}
        onUpdated={(updated) => {
          setOrgs((prev) => prev.map((o) => (o.id === updated.id ? updated : o)));
          void loadOrgs({ silent: true });
        }}
      />

      <DeleteOrgDialog
        org={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onDeleted={(deletedId) => {
          setOrgs((prev) => prev.filter((o) => o.id !== deletedId));
          void loadOrgs({ silent: true });
        }}
      />

      <OrgMembersDialog
        org={membersOrg}
        members={members}
        loading={loadingMembers}
        error={membersError}
        onClose={() => setMembersOrg(null)}
      />
    </Card>
  );
}
