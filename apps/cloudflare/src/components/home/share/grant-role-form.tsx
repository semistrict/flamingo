import { useMemo, useState, type FormEvent } from "react";
import { Loader2, Plus } from "lucide-react";
import type { Team } from "@flamingo/protocol";
import type { ResolvedOrgMember } from "@/api/console-databases-api.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
import {
  formatMemberPickerLabel,
  formatTeamPickerLabel,
  GRANT_ROLE_OPTIONS,
} from "./share-helpers";

export interface GrantRoleFormProps {
  databaseId: string;
  databaseName?: string;
  activeMembers: ResolvedOrgMember[];
  teams: Team[];
  loading: boolean;
  savingGrant: boolean;
  onGrant: (principal: string, role: string) => Promise<boolean>;
}

export function GrantRoleForm({
  databaseId,
  databaseName,
  activeMembers,
  teams,
  loading,
  savingGrant,
  onGrant,
}: GrantRoleFormProps) {
  const [selectedPrincipal, setSelectedPrincipal] = useState<string>("");
  const [manualPrincipal, setManualPrincipal] = useState("");
  const [useManualPrincipal, setUseManualPrincipal] = useState(false);
  const [selectedRolePreset, setSelectedRolePreset] = useState<string>("editor");
  const [customRoleInput, setCustomRoleInput] = useState("");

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

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (savingGrant) return;
    const rawTarget = (useManualPrincipal ? manualPrincipal : selectedPrincipal).trim();
    const roleValue =
      selectedRolePreset === "__custom__" ? customRoleInput.trim() : selectedRolePreset;
    if (!rawTarget || !roleValue) return;

    const granted = await onGrant(rawTarget, roleValue);
    if (granted) {
      setSelectedPrincipal("");
      setManualPrincipal("");
      setCustomRoleInput("");
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-2">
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
                {selectedPrincipal
                  ? (pickerLabelMap.get(selectedPrincipal) ?? selectedPrincipal)
                  : "Choose person or team…"}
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
  );
}
