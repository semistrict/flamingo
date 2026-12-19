import { Bot, Globe, Loader2, Shield, Trash2, User, Users } from "lucide-react";
import type { ResolvedRoleGrant } from "@/api/console-databases-api.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select";
import { STANDARD_ROLE_OPTIONS } from "./share-helpers";

export interface RoleGrantsListProps {
  grants: ResolvedRoleGrant[];
  currentUserId?: string;
  isOrgAdmin: boolean;
  ownerGrantCount: number;
  loading: boolean;
  loaded: boolean;
  compact: boolean;
  busyPrincipalId: string | null;
  onUpdateRole: (grant: ResolvedRoleGrant, nextRole: string) => void;
  onRevoke: (grant: ResolvedRoleGrant) => void;
}

export function RoleGrantsList({
  grants,
  currentUserId,
  isOrgAdmin,
  ownerGrantCount,
  loading,
  loaded,
  compact,
  busyPrincipalId,
  onUpdateRole,
  onRevoke,
}: RoleGrantsListProps) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
        <span>Who has access ({grants.length})</span>
        {loading && <Loader2 className="size-3 animate-spin" />}
      </div>

      {loading && !loaded ? (
        <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-4 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          <span>Loading people &amp; teams…</span>
        </div>
      ) : grants.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border/80 bg-muted/15 px-3 py-4 text-center text-xs text-muted-foreground">
          No explicit database-scoped roles yet. Organization admins automatically act as owners.
        </div>
      ) : (
        <div
          className={`divide-y divide-border/70 rounded-lg border border-border/80 bg-background/50 ${
            compact ? "max-h-60 overflow-y-auto" : ""
          }`}
        >
          {grants.map((grant) => {
            const isLastOwner =
              !isOrgAdmin && grant.roles.includes("owner") && ownerGrantCount <= 1;
            const isBusy = busyPrincipalId === grant.principalId;
            const primaryRole = grant.roles[0] ?? "viewer";
            const extraRoles = grant.roles.slice(1);
            const roleOptions = STANDARD_ROLE_OPTIONS.some((o) => o.value === primaryRole)
              ? STANDARD_ROLE_OPTIONS
              : [...STANDARD_ROLE_OPTIONS, { value: primaryRole, label: primaryRole }];

            return (
              <div
                key={grant.principalId}
                className="flex items-center justify-between gap-2 px-2.5 py-2"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border/80 bg-muted/50 text-muted-foreground">
                    {grant.principalType === "team" ? (
                      <Users
                        className="size-3.5"
                        style={grant.teamColor ? { color: grant.teamColor } : undefined}
                      />
                    ) : grant.principalType === "agent" ? (
                      <Bot className="size-3.5" />
                    ) : (
                      <User className="size-3.5" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="truncate text-xs font-medium text-foreground">
                        {grant.displayName}
                      </span>
                      {grant.principalId === currentUserId && (
                        <Badge variant="outline" className="px-1 py-0 text-[10px]">
                          you
                        </Badge>
                      )}
                      {grant.teamExternal && (
                        <Badge variant="outline" className="gap-0.5 px-1 py-0 text-[10px]">
                          <Globe className="size-2.5" />
                          External
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      {grant.secondaryLabel && (
                        <span className="truncate">{grant.secondaryLabel}</span>
                      )}
                      {extraRoles.map((r) => (
                        <Badge
                          key={r}
                          variant="secondary"
                          className="px-1 py-0 font-mono text-[10px]"
                        >
                          +{r}
                        </Badge>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <SelectField
                    aria-label={`Role for ${grant.displayName}`}
                    size="sm"
                    className="h-7 w-24 text-xs"
                    value={primaryRole}
                    disabled={isBusy || isLastOwner}
                    title={
                      isLastOwner
                        ? "Grant another principal the owner role before changing the last owner."
                        : undefined
                    }
                    onValueChange={(next) => onUpdateRole(grant, next)}
                    options={roleOptions}
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={isBusy || isLastOwner}
                    title={
                      isLastOwner
                        ? "Grant another principal the owner role before removing the last owner."
                        : `Revoke ${grant.displayName}`
                    }
                    aria-label={`Revoke access for ${grant.displayName}`}
                    className="size-7 px-0 text-muted-foreground hover:text-destructive"
                    onClick={() => onRevoke(grant)}
                  >
                    {isBusy ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <Trash2 className="size-3.5" />
                    )}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
        <Shield className="size-3 shrink-0" />
        <span>Org admins always have owner access to every database.</span>
      </p>
    </div>
  );
}
