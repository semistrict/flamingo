import { ArrowLeftRight, Globe, Pencil, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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
  type SuperadminOrgItem,
} from "./superadmin-orgs-shared";

interface SuperadminOrgsTableProps {
  orgs: SuperadminOrgItem[];
  loading: boolean;
  onOpenMembers: (org: SuperadminOrgItem) => void;
  onOpenEdit: (org: SuperadminOrgItem) => void;
  onDelete: (org: SuperadminOrgItem) => void;
}

export function SuperadminOrgsTable({
  orgs,
  loading,
  onOpenMembers,
  onOpenEdit,
  onDelete,
}: SuperadminOrgsTableProps) {
  return (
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
                          returnTo: "/console",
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
                    onClick={() => onOpenMembers(org)}
                  >
                    <Users className="size-3" />
                    <span>Users</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => onOpenEdit(org)}
                  >
                    <Pencil className="size-3" />
                    <span>Edit</span>
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    onClick={() => onDelete(org)}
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
  );
}
