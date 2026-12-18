import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Bot,
  Globe,
  Loader2,
  Plus,
  Share2,
  Shield,
  Trash2,
  User,
  Users,
} from "lucide-react";
import type { Team } from "@flamingo/protocol";
import type {
  DatabaseShareState,
  ResolvedOrgMember,
  ResolvedRoleGrant,
} from "@/api/console-databases-api.ts";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectField,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toastManager } from "@/components/ui/toast";
import { formatApiError } from "@/lib/api-error.ts";

const STANDARD_ROLE_OPTIONS = [
  { value: "viewer", label: "Viewer" },
  { value: "editor", label: "Editor" },
  { value: "owner", label: "Owner" },
] as const;

const GRANT_ROLE_OPTIONS = [
  ...STANDARD_ROLE_OPTIONS,
  { value: "__custom__", label: "Custom role…" },
] as const;

function formatMemberPickerLabel(member: ResolvedOrgMember): string {
  if (member.displayName && member.email) return `${member.displayName} (${member.email})`;
  return member.displayName || member.email || member.userSub || member.userId;
}

function formatTeamPickerLabel(team: Team): string {
  return `${team.name} (@${team.slug})`;
}

export interface DatabaseRolesManagerProps {
  databaseId: string;
  databaseName?: string;
  currentUserId?: string;
  isOrgAdmin?: boolean;
  sessionId?: string | null;
  /** Whether to load immediately (true in inline panels, controlled by `open` in popovers). */
  active?: boolean;
  compact?: boolean;
  onRolesChanged?: () => void;
}

/**
 * Interactive database access manager (People & Teams -> Roles).
 * Used inside both `ShareDatabasePopover` and `InternalsPanel`.
 */
export function DatabaseRolesManager({
  databaseId,
  databaseName,
  currentUserId,
  isOrgAdmin = false,
  sessionId,
  active = true,
  compact = false,
  onRolesChanged,
}: DatabaseRolesManagerProps) {
  const sessionHeaders = useMemo<Record<string, string>>(() => {
    const headers: Record<string, string> = {};
    if (sessionId) headers["X-Flamingo-Session-Id"] = sessionId;
    return headers;
  }, [sessionId]);

  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [grants, setGrants] = useState<ResolvedRoleGrant[]>([]);
  const [members, setMembers] = useState<ResolvedOrgMember[]>([]);
  const [teams, setTeams] = useState<Team[]>([]);

  // Grant form state
  const [selectedPrincipal, setSelectedPrincipal] = useState<string>("");
  const [manualPrincipal, setManualPrincipal] = useState("");
  const [useManualPrincipal, setUseManualPrincipal] = useState(false);
  const [selectedRolePreset, setSelectedRolePreset] = useState<string>("editor");
  const [customRoleInput, setCustomRoleInput] = useState("");
  const [savingGrant, setSavingGrant] = useState(false);
  const [busyPrincipalId, setBusyPrincipalId] = useState<string | null>(null);

  const fetchShareState = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/console/databases/${encodeURIComponent(databaseId)}/roles`,
        { headers: sessionHeaders },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(formatApiError(data, res.status));
        return;
      }
      const parsed = data as DatabaseShareState;
      setGrants(parsed.grants);
      setMembers(parsed.members);
      setTeams(parsed.teams);
      setLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error");
    } finally {
      setLoading(false);
    }
  }, [databaseId, sessionHeaders]);

  useEffect(() => {
    if (active && !loaded && !loading) {
      void fetchShareState();
    }
  }, [active, loaded, loading, fetchShareState]);

  const ownerGrantCount = useMemo(
    () => grants.filter((g) => g.roles.includes("owner")).length,
    [grants],
  );

  const activeMembers = useMemo(
    () => members.filter((m) => m.status === "active"),
    [members],
  );

  const pickerLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of activeMembers) {
      map.set(m.userId, formatMemberPickerLabel(m));
    }
    for (const t of teams) {
      map.set(`team:${t.id}`, formatTeamPickerLabel(t));
    }
    return map;
  }, [activeMembers, teams]);

  const hasPickerChoices = activeMembers.length > 0 || teams.length > 0;

  async function applyPrincipalRoles(principalId: string, nextRoles: string[]) {
    const res = await fetch(
      `/api/console/databases/${encodeURIComponent(databaseId)}/roles`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...sessionHeaders },
        body: JSON.stringify({ principalId, roles: nextRoles }),
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(formatApiError(data, res.status));
    }
    return data as { principalId: string; roles: string[]; grant: ResolvedRoleGrant | null };
  }

  async function handleGrantSubmit(e: FormEvent) {
    e.preventDefault();
    if (savingGrant) return;
    const rawTarget = (useManualPrincipal ? manualPrincipal : selectedPrincipal).trim();
    const roleValue =
      selectedRolePreset === "__custom__" ? customRoleInput.trim() : selectedRolePreset;
    if (!rawTarget || !roleValue) return;

    setSavingGrant(true);
    setError(null);
    try {
      const result = await applyPrincipalRoles(rawTarget, [roleValue]);
      if (result.grant) {
        const updatedGrant = result.grant;
        setGrants((prev) => {
          const filtered = prev.filter((g) => g.principalId !== updatedGrant.principalId);
          return [...filtered, updatedGrant].sort((a, b) => {
            const aOwner = a.roles.includes("owner") ? 0 : 1;
            const bOwner = b.roles.includes("owner") ? 0 : 1;
            if (aOwner !== bOwner) return aOwner - bOwner;
            return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: "base" });
          });
        });
      }
      setSelectedPrincipal("");
      setManualPrincipal("");
      setCustomRoleInput("");
      toastManager.add({
        title: `Granted "${roleValue}" access`,
        description: result.grant?.displayName ?? result.principalId,
        type: "success",
      });
      onRolesChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not grant role";
      setError(msg);
      toastManager.add({ title: "Could not grant access", description: msg, type: "error" });
    } finally {
      setSavingGrant(false);
    }
  }

  async function handleUpdateGrantRole(grant: ResolvedRoleGrant, nextRole: string) {
    if (busyPrincipalId || !nextRole.trim()) return;
    setBusyPrincipalId(grant.principalId);
    setError(null);
    try {
      const result = await applyPrincipalRoles(grant.principalId, [nextRole.trim()]);
      if (result.grant) {
        const updated = result.grant;
        setGrants((prev) =>
          prev.map((g) => (g.principalId === updated.principalId ? updated : g)),
        );
      }
      toastManager.add({
        title: `Updated ${grant.displayName} to "${nextRole.trim()}"`,
        type: "success",
      });
      onRolesChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not update role";
      setError(msg);
      toastManager.add({ title: "Could not update role", description: msg, type: "error" });
    } finally {
      setBusyPrincipalId(null);
    }
  }

  async function handleRevokeGrant(grant: ResolvedRoleGrant) {
    if (busyPrincipalId) return;
    setBusyPrincipalId(grant.principalId);
    setError(null);
    try {
      const res = await fetch(
        `/api/console/databases/${encodeURIComponent(databaseId)}/roles/${encodeURIComponent(grant.principalId)}`,
        {
          method: "DELETE",
          headers: sessionHeaders,
        },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = formatApiError(data, res.status);
        setError(msg);
        toastManager.add({ title: "Could not revoke access", description: msg, type: "error" });
        return;
      }
      setGrants((prev) => prev.filter((g) => g.principalId !== grant.principalId));
      toastManager.add({
        title: `Revoked access for ${grant.displayName}`,
        type: "success",
      });
      onRolesChanged?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setError(msg);
      toastManager.add({ title: "Network error", description: msg, type: "error" });
    } finally {
      setBusyPrincipalId(null);
    }
  }

  return (
    <div className="space-y-3">
      {/* Add Person or Team Form */}
      <form onSubmit={handleGrantSubmit} className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          {useManualPrincipal || !hasPickerChoices ? (
            <Input
              value={manualPrincipal}
              onChange={(e) => setManualPrincipal(e.target.value)}
              placeholder="usr_…, tm_…, team:slug, or agt_…"
              disabled={savingGrant}
              aria-label="Principal ID or team slug"
              className="h-8 min-w-0 flex-1 basis-40 font-mono text-xs"
            />
          ) : (
            <Select
              value={selectedPrincipal}
              onValueChange={(next) => {
                if (next !== null) setSelectedPrincipal(String(next));
              }}
              disabled={savingGrant || loading}
            >
              <SelectTrigger
                size="sm"
                aria-label={`Select person or team for ${databaseName ?? databaseId}`}
                className="min-w-0 flex-1 basis-44"
              >
                <SelectValue placeholder="Choose person or team…">
                  {selectedPrincipal ? (pickerLabelMap.get(selectedPrincipal) ?? selectedPrincipal) : "Choose person or team…"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {activeMembers.length > 0 && (
                  <SelectGroup>
                    <SelectGroupLabel>People</SelectGroupLabel>
                    {activeMembers.map((member) => (
                      <SelectItem
                        key={member.userId}
                        value={member.userId}
                        className="py-1.5 text-xs"
                      >
                        {formatMemberPickerLabel(member)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
                {activeMembers.length > 0 && teams.length > 0 && <SelectSeparator />}
                {teams.length > 0 && (
                  <SelectGroup>
                    <SelectGroupLabel>Teams</SelectGroupLabel>
                    {teams.map((team) => (
                      <SelectItem
                        key={team.id}
                        value={`team:${team.id}`}
                        className="py-1.5 text-xs"
                      >
                        {formatTeamPickerLabel(team)}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                )}
              </SelectContent>
            </Select>
          )}

          <SelectField
            aria-label="Role to grant"
            size="sm"
            className="w-28 shrink-0"
            value={selectedRolePreset}
            onValueChange={setSelectedRolePreset}
            disabled={savingGrant}
            options={GRANT_ROLE_OPTIONS}
          />
        </div>

        {selectedRolePreset === "__custom__" && (
          <Input
            value={customRoleInput}
            onChange={(e) => setCustomRoleInput(e.target.value)}
            placeholder="Custom role name (e.g. reviewer, billing)"
            disabled={savingGrant}
            aria-label="Custom role name"
            className="h-8 font-mono text-xs"
          />
        )}

        <div className="flex items-center justify-between gap-2">
          {hasPickerChoices ? (
            <button
              type="button"
              onClick={() => setUseManualPrincipal((v) => !v)}
              className="text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {useManualPrincipal ? "Pick from org people & teams" : "Enter ID manually"}
            </button>
          ) : (
            <span className="text-[11px] text-muted-foreground">
              Grant by user ID, team ID, or <code className="font-mono">team:slug</code>
            </span>
          )}
          <Button
            type="submit"
            size="xs"
            disabled={
              savingGrant ||
              !(useManualPrincipal ? manualPrincipal.trim() : selectedPrincipal) ||
              (selectedRolePreset === "__custom__" && !customRoleInput.trim())
            }
          >
            {savingGrant ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Plus className="size-3" />
            )}
            <span>Grant access</span>
          </Button>
        </div>
      </form>

      {error && (
        <Alert variant="destructive" className="text-xs">
          {error}
        </Alert>
      )}

      {/* Current Grants List */}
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
                      onValueChange={(next) => void handleUpdateGrantRole(grant, next)}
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
                      onClick={() => void handleRevokeGrant(grant)}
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
    </div>
  );
}

export interface ShareDatabasePopoverProps {
  databaseId: string;
  databaseName: string;
  currentUserId?: string;
  isOrgAdmin?: boolean;
  sessionId?: string | null;
  triggerVariant?: ButtonProps["variant"];
  triggerSize?: ButtonProps["size"];
  onRolesChanged?: () => void;
}

export function ShareDatabasePopover({
  databaseId,
  databaseName,
  currentUserId,
  isOrgAdmin = false,
  sessionId,
  triggerVariant = "outline",
  triggerSize = "sm",
  onRolesChanged,
}: ShareDatabasePopoverProps) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size={triggerSize}
            variant={triggerVariant}
            aria-label={`Share ${databaseName}`}
            title={`Share ${databaseName} with people and teams`}
          />
        }
      >
        <Share2 className="size-3.5" />
        <span>Share</span>
      </PopoverTrigger>

      <PopoverContent align="end" className="w-[min(92vw,420px)] space-y-3 p-4">
        <div>
          <PopoverTitle className="flex items-center gap-1.5">
            <Share2 className="size-3.5 text-primary" />
            <span className="truncate">Share &ldquo;{databaseName}&rdquo;</span>
          </PopoverTitle>
          <PopoverDescription>
            Grant people or teams database-scoped roles (<code className="font-mono">owner</code>,{" "}
            <code className="font-mono">editor</code>, <code className="font-mono">viewer</code>,
            or custom).
          </PopoverDescription>
        </div>

        <DatabaseRolesManager
          databaseId={databaseId}
          databaseName={databaseName}
          currentUserId={currentUserId}
          isOrgAdmin={isOrgAdmin}
          sessionId={sessionId}
          active={open}
          compact
          onRolesChanged={onRolesChanged}
        />
      </PopoverContent>
    </Popover>
  );
}
