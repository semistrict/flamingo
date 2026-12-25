import { useEffect, useState, type FormEvent } from "react";
import { Loader2, Mail, Trash2, UserPlus, Users } from "lucide-react";
import type { BouncerOrgInvitationItem, BouncerOrgMemberItem } from "@/bouncer.ts";
import type { PublicSessionUser } from "@/server/console-fns.ts";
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
import {
  buildSessionHeaders,
  StatusBannerAlert,
  type StatusBanner,
} from "./status-banner";
import { withCleanup } from "@/lib/pending.ts";

export interface OrgMembersPanelProps {
  orgName: string;
  session: PublicSessionUser;
  initialMembers: BouncerOrgMemberItem[];
  initialInvitations: BouncerOrgInvitationItem[];
  trackRequest: <T>(fn: () => Promise<T>) => Promise<T>;
}

export function OrgMembersPanel({
  orgName,
  session,
  initialMembers,
  initialInvitations,
  trackRequest,
}: OrgMembersPanelProps) {
  const [orgInvitations, setOrgInvitations] = useState(initialInvitations);
  useEffect(() => {
    setOrgInvitations(initialInvitations);
  }, [initialInvitations]);

  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "admin">("member");
  const [sendingInvite, setSendingInvite] = useState(false);
  const [inviteStatus, setInviteStatus] = useState<StatusBanner | null>(null);
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null);

  const sessionHeaders = buildSessionHeaders(session.sessionId);

  async function handleSendInvite(e: FormEvent) {
    e.preventDefault();
    const email = inviteEmail.trim();
    if (!email || sendingInvite) return;
    setSendingInvite(true);
    setInviteStatus({ kind: "default", title: `Sending invitation to ${email}…` });

    await trackRequest(async () => {
      await withCleanup(async () => {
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
        }
      }, () => {
        setSendingInvite(false);
      });
    });
  }

  async function handleRevokeInvite(invitationId: string) {
    if (revokingInviteId) return;
    setRevokingInviteId(invitationId);
    await trackRequest(async () => {
      await withCleanup(async () => {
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
      }, () => {
        setRevokingInviteId(null);
      });
    });
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <UserPlus className="size-4 text-primary" />
            Invite Coworker
          </CardTitle>
          <CardDescription>
            Send a Bouncer invitation email for{" "}
            <strong className="text-foreground">{orgName}</strong>.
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
            Members ({initialMembers.length})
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
              {initialMembers.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={3} className="text-muted-foreground">
                    {session.bouncerOrgId
                      ? "No members returned."
                      : "Personal workspace (only you)."}
                  </TableCell>
                </TableRow>
              ) : (
                initialMembers.map((m) => (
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
    </>
  );
}
