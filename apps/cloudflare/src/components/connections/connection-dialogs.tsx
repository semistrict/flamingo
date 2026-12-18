import { useEffect, useState, type FormEvent } from "react";
import { AlertTriangle, Info, Loader2 } from "lucide-react";
import {
  matchProviderByHosts,
  type DiscoveredOAuthMetadata,
  type Provider,
} from "@flamingo/protocol";
import type { PublicSessionUser } from "@/server/console-fns";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { ConnectionSetup } from "../connection-setup";
import {
  isInteractiveOAuth,
  providerForRegistration,
  registrationHosts,
  requestSummary,
} from "./connection-helpers";
import { BasicSecretInputs, MultiHeaderSecretInputs, SecretInput } from "./secret-inputs";
import { CloudflareAgentInstructionsBanner, Permissions } from "./shared-ui";
import {
  callConnectionsApi,
  CONNECTION_ACTION_LABELS,
  SUBTLE_CLASS,
  type Connection,
  type ConnectionAction,
  type ConnectionTestResult,
  type Members,
} from "./panel-shared";

function MaintainersSelector({
  session,
  members,
  connection,
}: {
  session: PublicSessionUser;
  members: Members;
  connection: Connection;
}) {
  const [selected, setSelected] = useState(connection.maintainers);
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<Members>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    callConnectionsApi<Members>(session, undefined, "?members", controller.signal)
      .then(setOptions)
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message);
      });
    return () => controller.abort();
  }, [session]);

  const choices = new Map(options?.map((m) => [m.id, m.label]));
  for (const m of members) {
    if (connection.maintainers.includes(m.id)) choices.set(m.id, m.label);
  }
  const filtered = [...choices].filter(([, label]) =>
    label.toLowerCase().includes(search.trim().toLowerCase()),
  );

  return (
    <div className="space-y-3">
      <Input
        type="search"
        placeholder="Search members"
        aria-label="Search members"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <input type="hidden" name="members" value={selected.join(",")} />
      <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border/80 bg-muted/20 p-1.5">
        {filtered.map(([id, label]) => {
          const checked = selected.includes(id);
          return (
            <label
              key={id}
              className="flex cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 text-sm transition-colors hover:bg-accent/70"
            >
              <Checkbox
                checked={checked}
                onCheckedChange={(next) =>
                  setSelected((prev) =>
                    next ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id),
                  )
                }
              />
              <span className="truncate">{label}</span>
            </label>
          );
        })}
        {options && !filtered.length && <p className={`p-2 ${SUBTLE_CLASS}`}>No matching members.</p>}
        {!options && !error && <p className={`p-2 ${SUBTLE_CLASS}`}>Loading members…</p>}
        {error && (
          <p role="alert" className="p-2 text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      {!selected.includes(session.userId) && (
        <p className="text-sm text-warning">Saving will remove your management access.</p>
      )}
    </div>
  );
}

function GrantAutomationOption() {
  const [automated, setAutomated] = useState(false);
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/80 bg-muted/20 p-3 text-sm">
      <input type="hidden" name="automated" value={automated ? "yes" : "no"} />
      <Checkbox
        className="mt-0.5"
        checked={automated}
        onCheckedChange={(checked) => setAutomated(Boolean(checked))}
      />
      <span>Also allow agents, service callers and trusted server bindings to use this key</span>
    </label>
  );
}

export interface ConnectionActionDialogProps {
  edit?: ConnectionAction;
  busy: boolean;
  error: string;
  session: PublicSessionUser;
  origin: string;
  members?: Members;
  workloadIssuer?: string;
  selectedProvider: Provider | null;
  onSelectProvider: (provider: Provider | null) => void;
  existingNames: ReadonlySet<string>;
  testResults: Record<string, ConnectionTestResult>;
  onDiscoverIssuer: (issuer: string) => Promise<DiscoveredOAuthMetadata>;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export function ConnectionActionDialog({
  edit,
  busy,
  error,
  session,
  origin,
  members,
  workloadIssuer,
  selectedProvider,
  onSelectProvider,
  existingNames,
  testResults,
  onDiscoverIssuer,
  onClose,
  onSubmit,
}: ConnectionActionDialogProps) {
  const isPickerStep =
    edit?.action === "create" && !edit.request && !edit.draft && !selectedProvider;

  const dialogProvider =
    edit?.action === "create"
      ? edit.draft?.registration
        ? providerForRegistration(edit.draft.registration)
        : edit.request
          ? matchProviderByHosts(edit.request.api.hosts)
          : selectedProvider ?? undefined
      : undefined;

  const dialogTitle = (() => {
    if (!edit) return "";
    if (edit.action === "create") {
      if (isPickerStep) return "Choose a provider";
      if (edit.draft) {
        return dialogProvider
          ? `Complete ${dialogProvider.name} setup`
          : "Complete connection setup";
      }
      if (edit.request) {
        return dialogProvider ? `Set up ${dialogProvider.name}` : "Set up connection";
      }
      return dialogProvider && dialogProvider.id !== "custom"
        ? `Set up ${dialogProvider.name}`
        : "Create custom connection";
    }
    if (edit.action === "maintainers") return "Manage maintainers";
    if (edit.action === "grant") return "Review access for " + edit.request.title;
    return CONNECTION_ACTION_LABELS[edit.action];
  })();

  const rotatePrefixHint =
    edit?.action === "rotate"
      ? edit.connection.registration.kind === "bearer"
        ? "Bearer "
        : edit.connection.registration.kind === "header" ||
            edit.connection.registration.kind === "query"
          ? edit.connection.registration.valuePrefix ??
            (edit.connection.registration.preset
              ? providerForRegistration(edit.connection.registration)?.service?.valuePrefix
              : undefined)
          : undefined
      : undefined;

  return (
    <Dialog
      open={!!edit}
      onOpenChange={(value) => {
        if (!value && !busy) onClose();
      }}
    >
      {edit && (
        <DialogContent
          className={
            isPickerStep
              ? "w-[min(94vw,760px)] overflow-hidden p-0 sm:p-0"
              : edit.action === "create"
                ? "w-[min(94vw,42rem)] overflow-hidden p-0 sm:max-w-2xl sm:p-0"
                : "w-[min(94vw,600px)] overflow-hidden p-0 sm:p-0"
          }
        >
          <form
            className="flex min-h-0 min-w-0 flex-1 flex-col [overflow-wrap:anywhere]"
            onSubmit={onSubmit}
          >
            <div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto p-5 sm:p-6">
              <div className="flex min-w-0 flex-col gap-4 [&>*]:min-w-0">
                <DialogHeader className="min-w-0 pr-6">
                  <DialogTitle>{dialogTitle}</DialogTitle>
                  <DialogDescription>
                    {edit.action === "create" &&
                      (isPickerStep
                        ? "Pick a curated provider for guided setup, or choose Custom API for any HTTPS service."
                        : edit.request
                          ? `Set up the connection for ${edit.request.title}, then review its access.`
                          : edit.draft
                            ? "Review the validated registration details and enter your secret to finish."
                            : "Follow the steps below to register this connection for your organization.")}
                    {edit.action === "grant" &&
                      `${requestSummary(edit.request)} via ${edit.connection.name} (${edit.request.alias}).`}
                    {edit.action === "disconnect" &&
                      `Remove ${edit.account.label} from all databases using ${edit.account.app} in this organization?`}
                    {edit.action === "rotate" &&
                      `Replace the credential for ${edit.connection.name} (${registrationHosts(edit.connection.registration).join(", ")}) across all approved databases.`}
                    {edit.action === "maintainers" &&
                      `Maintainers can replace the secret, approve databases and change who manages ${edit.connection.name}.`}
                    {edit.action === "suspend" &&
                      `Pause access to ${edit.connection.name} for every database until a maintainer resumes it?`}
                    {edit.action === "resume" &&
                      `Restore access to ${edit.connection.name} for all approved databases?`}
                    {edit.action === "revoke" &&
                      `Remove access to ${edit.connection.name} for ${edit.grant.title} (${edit.grant.alias})?`}
                  </DialogDescription>
                </DialogHeader>

                {edit.action === "create" && (
                  <ConnectionSetup
                    request={edit.request}
                    draft={edit.draft}
                    origin={origin}
                    orgId={session.orgId}
                    workloadIssuer={workloadIssuer}
                    selectedProvider={selectedProvider}
                    onSelectProvider={onSelectProvider}
                    existingNames={existingNames}
                    onDiscoverIssuer={onDiscoverIssuer}
                  />
                )}

                {edit.action === "rotate" && (
                  <div className="min-w-0 space-y-3">
                    {providerForRegistration(edit.connection.registration)?.id === "cloudflare" && (
                      <CloudflareAgentInstructionsBanner
                        connectionName={edit.connection.name}
                        mode={edit.connection.registration.kind === "oauth2" ? "oauth" : "service"}
                        origin={origin}
                        accountHint={testResults[edit.connection.name]?.account}
                        isRotation
                      />
                    )}
                    {edit.connection.registration.kind === "basic" ? (
                      <BasicSecretInputs />
                    ) : edit.connection.registration.kind === "headers" ? (
                      <MultiHeaderSecretInputs fixedFields={edit.connection.registration.fields} />
                    ) : (
                      <>
                        {rotatePrefixHint && (
                          <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
                            <Info className="mt-0.5 size-3.5 shrink-0" />
                            <span>
                              Paste your raw token — Flamingo adds{" "}
                              <code className="rounded bg-background/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
                                {rotatePrefixHint}
                              </code>{" "}
                              automatically.
                            </span>
                          </div>
                        )}
                        <SecretInput
                          label="New secret"
                          placeholder={
                            rotatePrefixHint
                              ? "Paste raw token (without prefix)"
                              : "Paste new secret"
                          }
                        />
                      </>
                    )}
                  </div>
                )}

                {edit.action === "maintainers" && members && (
                  <MaintainersSelector
                    session={session}
                    members={members}
                    connection={edit.connection}
                  />
                )}

                {edit.action === "grant" && (
                  <div className="space-y-3">
                    <Permissions api={edit.request.api} />
                    <p className={SUBTLE_CLASS}>
                      Database owners can change pages and rules and store returned data.
                    </p>
                    {isInteractiveOAuth(edit.connection.registration) ? (
                      <p className="text-sm text-foreground/90">
                        Each viewer must also authorize their own account from the site.
                      </p>
                    ) : (
                      <GrantAutomationOption key={edit.request.db + "/" + edit.request.alias} />
                    )}
                  </div>
                )}

                {error && (
                  <p role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                )}
              </div>
            </div>

            <DialogFooter className="shrink-0 flex-wrap border-t border-border/80 p-4 sm:px-6">
              <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
                Cancel
              </Button>
              {!isPickerStep && (
                <Button
                  type="submit"
                  disabled={busy}
                  variant={
                    ["revoke", "suspend", "disconnect"].includes(edit.action)
                      ? "destructive"
                      : "default"
                  }
                >
                  {busy && <Loader2 className="size-4 animate-spin" />}
                  <span>
                    {edit.action === "create" && edit.request
                      ? "Create and review access"
                      : CONNECTION_ACTION_LABELS[edit.action]}
                  </span>
                </Button>
              )}
            </DialogFooter>
          </form>
        </DialogContent>
      )}
    </Dialog>
  );
}

export interface DeleteConnectionDialogProps {
  target: Connection | null;
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}

export function DeleteConnectionDialog({
  target,
  busy,
  error,
  onClose,
  onConfirm,
}: DeleteConnectionDialogProps) {
  return (
    <AlertDialog
      open={!!target}
      onOpenChange={(openState) => {
        if (!openState && !busy) onClose();
      }}
    >
      {target && (
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <AlertTriangle className="size-4 text-rose-600 dark:text-rose-400" />
              <span>Delete &ldquo;{target.name}&rdquo;?</span>
            </AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes the{" "}
              <strong className="font-mono text-foreground">{target.name}</strong>{" "}
              {target.registration.kind === "aws_oidc"
                ? "connection and retires its immutable OIDC subject."
                : "connection and its stored credential."}
              {target.grants.length > 0
                ? ` ${target.grants.length} approved ${target.grants.length === 1 ? "database" : "databases"} will immediately lose access.`
                : " This action cannot be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button type="button" variant="destructive" disabled={busy} onClick={onConfirm}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              <span>Delete connection</span>
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  );
}
