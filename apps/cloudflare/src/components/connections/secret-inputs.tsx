import { useState, type ReactNode } from "react";
import { Eye, EyeOff, Info, Plus, Trash2 } from "lucide-react";
import type { ConnectionRegistration as Registration, Provider } from "@flamingo/protocol";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function SecretInput({
  label,
  helperText,
  placeholder,
  name = "secret",
  required = true,
}: {
  label: string;
  helperText?: string;
  placeholder?: string;
  name?: string;
  required?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="grid gap-1.5">
      <label className="grid gap-1.5 text-sm font-medium">
        <span>{label}</span>
        <div className="relative">
          <Input
            type={revealed ? "text" : "password"}
            name={name}
            required={required}
            autoComplete="new-password"
            maxLength={8192}
            placeholder={placeholder}
            className="pr-9 font-mono text-xs sm:text-sm"
          />
          <button
            type="button"
            onClick={() => setRevealed((prev) => !prev)}
            aria-label={revealed ? "Hide secret" : "Reveal secret"}
            title={revealed ? "Hide secret" : "Reveal secret"}
            className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        </div>
      </label>
      {helperText && <p className="text-xs text-muted-foreground">{helperText}</p>}
    </div>
  );
}

export function BasicSecretInputs() {
  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
        <Info className="mt-0.5 size-3.5 shrink-0" />
        <span>
          Username and password are sealed together and sent as RFC 7617{" "}
          <code className="rounded bg-background/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
            Authorization: Basic
          </code>
          .
        </span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1.5 text-sm font-medium">
          <span>Username</span>
          <Input
            name="basicUsername"
            required
            autoComplete="off"
            placeholder="e.g. api-user"
            className="font-mono text-xs sm:text-sm"
          />
        </label>
        <SecretInput
          name="basicPassword"
          label="Password"
          placeholder="Paste password or token"
        />
      </div>
    </div>
  );
}

export function AwsAccessKeyInputs() {
  return (
    <div className="space-y-1.5">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1.5 text-sm font-medium">
          <span>Access key ID</span>
          <Input
            name="awsAccessKeyId"
            required
            autoComplete="off"
            spellCheck={false}
            placeholder="AKIA..."
            className="font-mono text-xs sm:text-sm"
          />
        </label>
        <SecretInput
          name="awsSecretAccessKey"
          label="Secret access key"
          placeholder="Paste secret access key"
        />
      </div>
      <p className="text-xs text-muted-foreground">
        Both parts are encrypted together in your organization vault. Flamingo signs approved requests with them and never sends the secret to AWS.
      </p>
    </div>
  );
}

export function MultiHeaderSecretInputs({
  fixedFields,
}: {
  /** When set (e.g. draft or secret rotation), header names are locked to these fields. */
  fixedFields?: readonly string[];
}) {
  const [rows, setRows] = useState<Array<{ id: number; name: string }>>(() =>
    fixedFields?.length
      ? fixedFields.map((name, idx) => ({ id: idx + 1, name }))
      : [
          { id: 1, name: "X-API-Key" },
          { id: 2, name: "X-Account-ID" },
        ],
  );
  const [nextId, setNextId] = useState(() => (fixedFields?.length ?? 2) + 1);
  const [revealed, setRevealed] = useState<Record<number, boolean>>({});
  const locked = Boolean(fixedFields?.length);

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">Sealed request headers</span>
        {!locked && rows.length < 16 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              setRows((prev) => [...prev, { id: nextId, name: "" }]);
              setNextId((prev) => prev + 1);
            }}
          >
            <Plus className="size-3.5" />
            <span>Add header</span>
          </Button>
        )}
      </div>

      <div className="space-y-2">
        {rows.map((item, idx) => {
          const isShown = Boolean(revealed[item.id]);
          return (
            <div key={item.id} className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1.3fr_auto]">
              <Input
                name="headerName"
                required
                readOnly={locked}
                value={item.name}
                onChange={(e) => {
                  const val = e.target.value;
                  setRows((prev) => prev.map((r) => (r.id === item.id ? { ...r, name: val } : r)));
                }}
                aria-label={`Header ${idx + 1} name`}
                placeholder="X-API-Key"
                autoComplete="off"
                className="font-mono text-xs sm:text-sm"
              />
              <div className="relative">
                <Input
                  type={isShown ? "text" : "password"}
                  name="headerValue"
                  required
                  autoComplete="new-password"
                  maxLength={8192}
                  aria-label={`Header ${idx + 1} value`}
                  placeholder="Paste secret header value"
                  className="pr-9 font-mono text-xs sm:text-sm"
                />
                <button
                  type="button"
                  onClick={() => setRevealed((prev) => ({ ...prev, [item.id]: !prev[item.id] }))}
                  aria-label={isShown ? "Hide header value" : "Reveal header value"}
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  {isShown ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              </div>
              {!locked && (
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  disabled={rows.length <= 1}
                  aria-label="Remove header"
                  onClick={() => setRows((prev) => prev.filter((r) => r.id !== item.id))}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              )}
            </div>
          );
        })}
      </div>

      <p className="text-xs text-muted-foreground">
        Each header value is encrypted together in your organization vault and injected on approved calls.
      </p>
    </div>
  );
}

/** The inputs for one kind's secret. `children` is the single input of a kind whose secret is one value. */
export function SecretInputsForKind({
  kind,
  fixedFields,
  children,
}: {
  kind: Registration["kind"];
  fixedFields?: readonly string[];
  children: ReactNode;
}) {
  switch (kind) {
    case "aws_oidc":
      return null;
    case "aws_access_key":
      return <AwsAccessKeyInputs />;
    case "basic":
      return <BasicSecretInputs />;
    case "headers":
      return <MultiHeaderSecretInputs fixedFields={fixedFields} />;
    default:
      return children;
  }
}

export function CredentialFieldsSection({
  registration,
  matchedProvider,
  isCustomProvider,
  isOAuth,
  kind,
  fieldResetKey,
  defaultFieldValue,
  customPrefix,
  onCustomPrefixChange,
  effectiveValuePrefix,
  hasDraft,
  automaticHeaders,
  secretLabel,
}: {
  registration?: Registration;
  matchedProvider?: Provider;
  isCustomProvider: boolean;
  isOAuth: boolean;
  kind: Registration["kind"];
  fieldResetKey: string;
  defaultFieldValue: string;
  customPrefix: string;
  onCustomPrefixChange: (next: string) => void;
  effectiveValuePrefix?: string;
  hasDraft: boolean;
  automaticHeaders?: Record<string, string>;
  secretLabel: string;
}) {
  return (
    <>
      {/* Credential Identifier (Client ID / Header Name / Query Param Name) */}
      {(isOAuth || kind === "header" || kind === "query") && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>
            {isOAuth ? "Client ID" : kind === "header" ? "Header name" : "Query parameter name"}
          </span>
          <Input
            key={fieldResetKey}
            name={isOAuth ? "clientId" : "field"}
            required
            defaultValue={defaultFieldValue}
            readOnly={Boolean(registration || (!isOAuth && !isCustomProvider && matchedProvider?.service))}
            autoComplete="off"
            placeholder={
              isOAuth
                ? "Paste OAuth Client ID"
                : kind === "header"
                  ? "Authorization"
                  : "api_key"
            }
            className="font-mono text-xs sm:text-sm"
          />
        </label>
      )}

      {/* Optional Value Prefix Input for Custom Header Connections */}
      {!registration && isCustomProvider && kind === "header" && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>Value prefix (optional)</span>
          <Input
            value={customPrefix}
            onChange={(e) => onCustomPrefixChange(e.target.value)}
            placeholder='e.g. "Bearer " (include trailing space)'
            autoComplete="off"
            className="font-mono text-xs sm:text-sm"
          />
          <span className="text-xs font-normal text-muted-foreground">
            Leave empty to send the secret verbatim, or enter a prefix like <code>Bearer </code>.
          </span>
        </label>
      )}

      {/* Clear Raw-Token UX Banner When valuePrefix Is Active */}
      {!isOAuth && effectiveValuePrefix && kind !== "basic" && kind !== "headers" && (
        <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Paste your raw token — Flamingo adds{" "}
            <code className="rounded bg-background/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
              {effectiveValuePrefix}
            </code>{" "}
            automatically.
          </span>
        </div>
      )}

      {/* Automatic Provider Default Headers Note */}
      {!hasDraft && automaticHeaders && Object.keys(automaticHeaders).length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>Automatic headers:</span>
          {Object.entries(automaticHeaders).map(([k, v]) => (
            <code
              key={k}
              className="rounded border border-border/75 bg-muted/40 px-1.5 py-0.5 font-mono text-[11px] text-foreground/85"
            >
              {k}: {v}
            </code>
          ))}
        </div>
      )}

      {/* Secret Inputs (Single Secret / HTTP Basic / Multi-Header / AWS Access Key) */}
      <SecretInputsForKind
        key={`secret:${fieldResetKey}`}
        kind={kind}
        fixedFields={registration?.kind === "headers" ? registration.fields : undefined}
      >
        <SecretInput
          label={secretLabel}
          placeholder={
            isOAuth
              ? "Paste OAuth Client Secret"
              : effectiveValuePrefix
                ? "Paste raw token (without prefix)"
                : "Paste secret value"
          }
          helperText={
            !isOAuth && !effectiveValuePrefix && !isCustomProvider && matchedProvider?.service
              ? `Sent directly in the ${matchedProvider.service.field} header.`
              : undefined
          }
        />
      </SecretInputsForKind>
    </>
  );
}
