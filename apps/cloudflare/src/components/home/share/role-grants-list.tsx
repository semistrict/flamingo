import type { ReactNode } from "react";
import { Bot, Building2, Folder, Globe, Loader2, Shield, Trash2, User, Users } from "lucide-react";
import { ORG_MEMBERS_PRINCIPAL_ID } from "@flamingo/protocol";
import type {
  ResolvedInheritedRoleGrant,
  ResolvedRoleGrant,
} from "../../../api/console-databases-api.ts";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { SelectField } from "../../ui/select";
import { formatRoleLabel, STANDARD_ROLE_OPTIONS } from "./share-helpers";

export interface RoleGrantsListProps {
  grants: ResolvedRoleGrant[];
  inheritedGrants?: ResolvedInheritedRoleGrant[];
  currentUserId?: string;
  isOrgAdmin: boolean;
  ownerGrantCount: number;
  loading: boolean;
  loaded: boolean;
  compact: boolean;
  busyPrincipalId: string | null;
  readOnly?: boolean;
  emptyMessage?: string;
  footerNote?: ReactNode;
  onUpdateRole: (grant: ResolvedRoleGrant, nextRole: string) => void;
  onRevoke: (grant: ResolvedRoleGrant) => void;
}

function PrincipalAvatar({ grant }: { grant: ResolvedRoleGrant }) {
  return (
    <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border/80 bg-muted/50 text-muted-foreground">
      {grant.principalType === "org_members" ? (
        <Building2 className="size-3.5 text-primary" />
      ) : grant.principalType === "team" ? (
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
  );
}

const ROLES_IN_RULES = (
  <>
    Roles appear in{" "}
    <code className="font-mono text-[10px]">request.auth.token.flamingo.roles</code> for your
    Security Rules. Database management always requires the{" "}
    <code className="font-mono text-[10px]">owner</code> role (or org admin).
  </>
);

export function RoleGrantsList({
  grants,
  inheritedGrants = [],
  currentUserId,
  isOrgAdmin,
  ownerGrantCount,
  loading,
  loaded,
  compact,
  busyPrincipalId,
  readOnly = false,
  emptyMessage = "No explicit database-scoped roles yet. Organization admins automatically act as owners.",
  footerNote = ROLES_IN_RULES,
  onUpdateRole,
  onRevoke,
}: RoleGrantsListProps) {
  return (
    <div className="space-y-3">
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
            {emptyMessage}
          </div>
        ) : (
          <div
            className={`divide-y divide-border/70 rounded-lg border border-border/80 bg-background/50 ${
              compact ? "max-h-60 overflow-y-auto" : ""
            }`}
          >
            {grants.map((grant) => {
              const isLastOwner =
                !isOrgAdmin &&
                grant.principalId !== ORG_MEMBERS_PRINCIPAL_ID &&
                grant.roles.includes("owner") &&
                ownerGrantCount <= 1;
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
                    <PrincipalAvatar grant={grant} />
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

                  {readOnly ? (
                    <div className="flex shrink-0 items-center gap-1">
                      {grant.roles.map((r) => (
                        <Badge key={r} variant="secondary" className="text-[10px]">
                          {formatRoleLabel(r)}
                        </Badge>
                      ))}
                    </div>
                  ) : (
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
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {inheritedGrants.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
            Inherited access ({inheritedGrants.length})
          </div>
          <div
            className={`divide-y divide-border/70 rounded-lg border border-border/80 bg-muted/20 ${
              compact ? "max-h-40 overflow-y-auto" : ""
            }`}
          >
            {inheritedGrants.map((grant) => (
              <div
                key={`${grant.source}:${grant.principalId}`}
                className="flex items-center justify-between gap-2 px-2.5 py-2"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <PrincipalAvatar grant={grant} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="truncate text-xs font-medium text-foreground">
                        {grant.displayName}
                      </span>
                      {grant.source === "folder" ? (
                        <Badge variant="outline" className="gap-0.5 px-1.5 py-0 text-[10px]">
                          <Folder className="size-2.5" />
                          Inherited · {grant.folderName ?? "Folder"}
                        </Badge>
                      ) : (
                        <Badge variant="secondary" className="gap-0.5 px-1.5 py-0 text-[10px]">
                          <Building2 className="size-2.5" />
                          Org default
                        </Badge>
                      )}
                    </div>
                    {grant.secondaryLabel && (
                      <p className="truncate text-[11px] text-muted-foreground">
                        {grant.secondaryLabel}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                  {grant.roles.map((r) => (
                    <Badge key={r} variant="secondary" className="text-[10px]">
                      {formatRoleLabel(r)}
                    </Badge>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <p className="flex items-center gap-1 text-[11px] text-muted-foreground">
        <Shield className="size-3 shrink-0" />
        <span>{footerNote}</span>
      </p>
    </div>
  );
}
