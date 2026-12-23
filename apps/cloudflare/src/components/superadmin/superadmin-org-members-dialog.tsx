import { Loader2, UserCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  bouncerImpersonateHref,
  type SuperadminMemberItem,
  type SuperadminOrgItem,
} from "./superadmin-orgs-shared";

interface OrgMembersDialogProps {
  org: SuperadminOrgItem | null;
  members: SuperadminMemberItem[];
  loading: boolean;
  error: string | null;
  onClose: () => void;
}

export function OrgMembersDialog({
  org,
  members,
  loading,
  error,
  onClose,
}: OrgMembersDialogProps) {
  return (
    <Dialog open={org !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Impersonate User in {org?.name}</DialogTitle>
          <DialogDescription>
            Opens Bouncer confirmation to act as any member with their exact identity, roles, and
            Security Rules.
          </DialogDescription>
        </DialogHeader>
        {error && <div className="text-xs text-destructive">{error}</div>}
        {loading ? (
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
                      {m.user_sub && org ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            size="xs"
                            variant="outline"
                            render={
                              <a
                                href={bouncerImpersonateHref({
                                  sub: m.user_sub,
                                  organizationId: org.id,
                                  returnTo: "/console",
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
                                  returnTo: "/console",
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
  );
}
