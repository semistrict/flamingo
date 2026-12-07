import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { BookOpen, KeyRound, Loader2, LockKeyhole, RefreshCw, ShieldCheck } from "lucide-react";
import {
  DEFAULT_WORKLOAD_AUDIENCE,
  OrgEncryptionSetInputSchema,
  RESTORE_WINDOW_DAYS,
  type OrgEncryptionConfig,
  type OrgEncryptionSetInput,
} from "@flamingo/protocol";
import { CopyButton } from "@/components/copy-button";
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
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { toastManager } from "@/components/ui/toast";
import { consoleApiError, type ConsoleApiError } from "@/lib/api-error.ts";

/** The console's door to the `org_encryption_get` / `_set` / `_remove` commands. */
const ENDPOINT = "/api/console/org/encryption";
const GUIDE_SLUG = "encryption";

interface OrgEncryptionCardProps {
  orgName: string;
  isOrgAdmin: boolean;
  /** Database names by id, to name databases still moving to the current key. */
  databaseNames: ReadonlyMap<string, string>;
}

type FieldName = "keyArn" | "roleArn" | "audience";
type FormValues = Record<FieldName, string>;
type FieldErrors = Partial<Record<FieldName, string>>;

async function callEncryption(
  method: "GET" | "PUT" | "DELETE",
  body?: OrgEncryptionSetInput,
): Promise<{ ok: true; config: OrgEncryptionConfig } | { ok: false; error: ConsoleApiError }> {
  try {
    const res = await fetch(ENDPOINT, {
      method,
      credentials: "same-origin",
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const data: unknown = await res.json().catch(() => null);
    return res.ok ? { ok: true, config: data as OrgEncryptionConfig } : { ok: false, error: consoleApiError(data, res.status) };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: null,
        message: err instanceof Error ? err.message : "The request did not reach Flamingo.",
        hint: "Check your connection and try again.",
      },
    };
  }
}

/** The form's values for a configuration: its current key, ready to change. */
function formValuesFor(config: Pick<OrgEncryptionConfig, "keyRef" | "roleArn" | "audience">): FormValues {
  return {
    keyArn: config.keyRef ?? "",
    roleArn: config.roleArn ?? "",
    audience: config.audience && config.audience !== DEFAULT_WORKLOAD_AUDIENCE ? config.audience : "",
  };
}

/** Check the form with the command's own input schema, so the browser refuses what the server would. */
function validateForm(values: FormValues): { input: OrgEncryptionSetInput } | { errors: FieldErrors } {
  const audience = values.audience.trim();
  const parsed = OrgEncryptionSetInputSchema.safeParse({
    provider: "aws-kms",
    keyArn: values.keyArn.trim(),
    roleArn: values.roleArn.trim(),
    ...(audience ? { audience } : {}),
  });
  if (parsed.success) return { input: parsed.data };
  const errors: FieldErrors = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0];
    if (field === "keyArn" || field === "roleArn" || field === "audience") errors[field] ??= issue.message;
  }
  return { errors };
}

/** An ISO timestamp to the minute, in UTC like the audit log. */
function formatTime(iso: string | null): string {
  return iso ? `${iso.replace("T", " ").slice(0, 16)} UTC` : "Never";
}

/** The host part of the issuer: the prefix of the condition keys in the role's trust policy. */
function issuerHost(issuer: string): string {
  try {
    return new URL(issuer).host;
  } catch {
    return issuer;
  }
}

export function OrgEncryptionCard({ orgName, isOrgAdmin, databaseNames }: OrgEncryptionCardProps) {
  const [config, setConfig] = useState<OrgEncryptionConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ConsoleApiError | null>(null);

  async function load() {
    setLoading(true);
    const result = await callEncryption("GET");
    if (result.ok) {
      setConfig(result.config);
      setLoadError(null);
    } else {
      setLoadError(result.error);
    }
    setLoading(false);
  }

  // Load once on mount; the Refresh button reloads.
  useEffect(() => {
    void load();
  }, []);

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <LockKeyhole className="size-4 text-primary" />
                Encryption
              </CardTitle>
              <CardDescription className="mt-1">
                Every database in <strong className="text-foreground">{orgName}</strong> is encrypted
                with its own data key. By default Flamingo holds the key that wraps it; with a symmetric
                key in your own AWS KMS, you do.
              </CardDescription>
            </div>
            <Button size="sm" variant="ghost" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          {!isOrgAdmin && (
            <Alert>
              <div>
                Only organization <strong className="text-foreground">admins</strong> can change the
                encryption key. You can see how it is set up here.
              </div>
            </Alert>
          )}
          {loadError && <ErrorAlert title="Could not load the encryption settings" error={loadError} />}
          {!config ? (
            !loadError && (
              <div className="flex items-center gap-2 rounded-lg border border-border/60 p-4 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                <span>Loading encryption settings…</span>
              </div>
            )
          ) : (
            <>
              <CurrentKey config={config} />
              {config.rewrap.pending.length > 0 && (
                <RewrapProgress config={config} databaseNames={databaseNames} />
              )}
              <Coverage />
            </>
          )}
        </CardContent>
      </Card>

      {config && <TrustValues config={config} />}

      {config && isOrgAdmin && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <KeyRound className="size-4 text-primary" />
              {config.provider === "aws-kms" ? "Change your AWS KMS key" : "Use your own AWS KMS key"}
            </CardTitle>
            <CardDescription>
              Before you save, follow the{" "}
              <GuideLink hash="set-up-your-own-aws-kms-key">setup guide</GuideLink>: add Flamingo as an
              identity provider in IAM, create a symmetric KMS key and a role, and let the role use
              the key.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <KeyForm config={config} onSaved={setConfig} />
            {config.provider === "aws-kms" && <RemoveKey onRemoved={setConfig} />}
          </CardContent>
        </Card>
      )}

      {config?.provider === "aws-kms" && <Revocation />}
    </div>
  );
}

function CurrentKey({ config }: { config: OrgEncryptionConfig }) {
  const own = config.provider === "aws-kms";
  return (
    <section aria-labelledby="encryption-current" className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="encryption-current" className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
          Current key
        </h3>
        <Badge variant={own ? "default" : "secondary"}>{own ? "Your AWS KMS key" : "Flamingo platform key"}</Badge>
        {config.status === "active" ? (
          <Badge variant="success">Active</Badge>
        ) : (
          <Badge variant="outline">{config.status === "rewrapping" ? "Moving databases" : "Re-encrypting older databases"}</Badge>
        )}
      </div>
      {own ? (
        <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
          <Detail label="Key ARN" value={config.keyRef} mono copy />
          <Detail label="Role ARN" value={config.roleArn} mono copy />
          <Detail label="Region" value={config.region} mono />
          <Detail label="Audience" value={config.audience} mono />
          <Detail label="Turned on" value={formatTime(config.enabledAt)} />
          <Detail label="Last verified" value={formatTime(config.lastVerifiedAt)} />
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">
          Flamingo wraps your databases&apos; data keys with a key it derives for this organization:
          your data is encrypted, and Flamingo can unwrap its keys. Nothing to set up.
        </p>
      )}
      {config.lastError && (
        <Alert variant="destructive">
          <div className="min-w-0 space-y-1">
            <div className="font-medium">The last call to your key failed</div>
            <pre className="font-mono text-xs break-all whitespace-pre-wrap opacity-90">{config.lastError}</pre>
          </div>
        </Alert>
      )}
    </section>
  );
}

function Detail({ label, value, mono, copy }: { label: string; value: string | null; mono?: boolean; copy?: boolean }) {
  return (
    <>
      <dt className="text-xs font-medium text-muted-foreground sm:pt-0.5">{label}</dt>
      <dd className="flex min-w-0 items-center gap-2">
        <span className={`min-w-0 break-all ${mono ? "font-mono text-xs" : ""}`}>{value ?? "—"}</span>
        {copy && value && <CopyButton value={value} label="Copy" aria-label={`Copy ${label}`} className="shrink-0" />}
      </dd>
    </>
  );
}

function RewrapProgress({ config, databaseNames }: { config: OrgEncryptionConfig; databaseNames: ReadonlyMap<string, string> }) {
  const pending = config.rewrap.pending;
  const failing = pending.filter((p) => p.lastError).length;
  const noun = pending.length === 1 ? "database still has its" : "databases still have their";
  return (
    <section aria-labelledby="encryption-rewrap" className="space-y-3">
      <h3 id="encryption-rewrap" className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
        Moving databases to the current key
      </h3>
      <p className="text-sm text-muted-foreground">
        {pending.length} {noun} data key wrapped by the previous key
        {failing > 0 ? `; ${failing} failed on the last attempt and will be retried` : ""}. Flamingo
        rewraps {pending.length === 1 ? "it" : "them"} in the background, and a database in use moves within 5 minutes. Only the small
        data key is rewrapped; your data is not re-encrypted. If the previous key was your own AWS KMS
        key, keep it enabled, with its key policy in place, until the status shows Active.
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Database</TableHead>
            <TableHead>Attempts</TableHead>
            <TableHead>Last error</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {pending.map((p) => (
            <TableRow key={p.databaseId}>
              <TableCell>
                <div className="font-medium text-foreground">{databaseNames.get(p.databaseId) ?? p.databaseId}</div>
                {databaseNames.has(p.databaseId) && (
                  <div className="font-mono text-[11px] text-muted-foreground">{p.databaseId}</div>
                )}
              </TableCell>
              <TableCell>{p.attempts}</TableCell>
              <TableCell className="max-w-md font-mono text-xs break-all whitespace-pre-wrap text-rose-200">
                {p.lastError ?? <span className="text-muted-foreground">—</span>}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}

function Coverage() {
  return (
    <section aria-labelledby="encryption-coverage" className="space-y-2 text-sm">
      <h3 id="encryption-coverage" className="text-xs font-medium tracking-wider text-muted-foreground uppercase">
        What the data key protects
      </h3>
      <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
        <li>
          Each database&apos;s record data: documents, index values, the change log, database logs and
          the rest of its content.
        </li>
        <li>
          Its files: uploaded files, hosted page files and the site&apos;s preview image, each stored
          under a key of its own.
        </li>
        <li>
          <code className="font-mono text-xs text-foreground">$secret</code> values, such as API keys
          and OAuth client secrets of outside APIs, and the OAuth tokens Flamingo stores for them.
        </li>
        <li>
          Identity keys: each database&apos;s <code className="font-mono text-xs text-foreground">$identity</code>{" "}
          seal and signing keys, and each agent session&apos;s signing key.
        </li>
      </ul>
      <p className="text-muted-foreground">
        Still readable: ids, collection names, sizes and timestamps, which indexed values are equal
        (not the values), the text of fields a database&apos;s rules allowlist for full-text search (
        <code className="font-mono text-xs text-foreground">unencrypted: true</code>; no other field is
        searchable there), and in file storage each file&apos;s name (with the organization, database
        and file ids), size, content type and SHA-256 hash. A database created before every database
        was encrypted re-encrypts what it stored in plaintext the first time it is used; its earlier
        plaintext stays in point-in-time history for {RESTORE_WINDOW_DAYS} days.{" "}
        <GuideLink hash="what-someone-who-can-read-the-storage-still-learns">Details</GuideLink>
      </p>
    </section>
  );
}

function TrustValues({ config }: { config: OrgEncryptionConfig }) {
  const { issuer, subject, audience } = config.trust;
  const host = issuerHost(issuer);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ShieldCheck className="size-4 text-primary" />
          Values for your AWS setup
        </CardTitle>
        <CardDescription>
          Flamingo holds no AWS credentials of yours. For each call it signs a short-lived token for
          this organization and exchanges it for temporary credentials of a role you create. Your IAM
          setup trusts that token through these three values. <GuideLink>Read the encryption guide</GuideLink>
        </CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="space-y-4">
          <TrustValue label="Issuer" value={issuer}>
            In IAM, <strong className="text-foreground">Identity providers → Add provider → OpenID Connect</strong>:
            use it as the provider URL. The role&apos;s trust policy names that provider as its federated
            principal.
          </TrustValue>
          <TrustValue label="Subject" value={subject}>
            In the role&apos;s trust policy, the condition{" "}
            <code className="font-mono text-xs text-foreground">{host}:sub</code> must equal it. This limits the
            role to this organization.
          </TrustValue>
          <TrustValue label="Audience" value={audience}>
            The audience (client ID) of the identity provider in IAM, and the condition{" "}
            <code className="font-mono text-xs text-foreground">{host}:aud</code> in the role&apos;s trust policy.
          </TrustValue>
        </dl>
      </CardContent>
    </Card>
  );
}

function TrustValue({ label, value, children }: { label: string; value: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="space-y-1.5">
        <div className="flex min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
          <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground">{value}</code>
          <CopyButton value={value} label={`Copy ${label.toLowerCase()}`} className="shrink-0" />
        </div>
        <p className="text-xs text-muted-foreground">{children}</p>
      </dd>
    </div>
  );
}

function KeyForm({ config, onSaved }: { config: OrgEncryptionConfig; onSaved: (config: OrgEncryptionConfig) => void }) {
  const [values, setValues] = useState<FormValues>(() => formValuesFor(config));
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [saveError, setSaveError] = useState<ConsoleApiError | null>(null);
  const [saving, setSaving] = useState(false);

  // A removal (or another change) resets the form to the key now in use.
  const { keyRef, roleArn, audience } = config;
  useEffect(() => {
    setValues(formValuesFor({ keyRef, roleArn, audience }));
  }, [keyRef, roleArn, audience]);

  function setField(field: FieldName, value: string) {
    setValues((prev) => ({ ...prev, [field]: value }));
    setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    const checked = validateForm(values);
    if ("errors" in checked) {
      setFieldErrors(checked.errors);
      setSaveError(null);
      return;
    }
    setFieldErrors({});
    setSaveError(null);
    setSaving(true);
    const result = await callEncryption("PUT", checked.input);
    setSaving(false);
    if (!result.ok) {
      setSaveError(result.error);
      return;
    }
    onSaved(result.config);
    toastManager.add({
      title: "Your AWS KMS key is saved",
      description:
        result.config.status === "rewrapping"
          ? "New databases use it now. Existing databases are moving to it in the background."
          : "Every database uses it now.",
      type: "success",
    });
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      <FormField
        id="encryption-key-arn"
        label="Key ARN"
        value={values.keyArn}
        onChange={(v) => setField("keyArn", v)}
        placeholder="arn:aws:kms:eu-west-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab"
        error={fieldErrors.keyArn}
        disabled={saving}
        help="The ARN of a symmetric key, not an alias: an alias can be pointed at another key."
      />
      <FormField
        id="encryption-role-arn"
        label="Role ARN"
        value={values.roleArn}
        onChange={(v) => setField("roleArn", v)}
        placeholder="arn:aws:iam::111122223333:role/flamingo"
        error={fieldErrors.roleArn}
        disabled={saving}
        help="The role Flamingo assumes. Its trust policy must name the issuer, subject and audience above."
      />
      <FormField
        id="encryption-audience"
        label="Audience (optional)"
        value={values.audience}
        onChange={(v) => setField("audience", v)}
        placeholder={DEFAULT_WORKLOAD_AUDIENCE}
        error={fieldErrors.audience}
        disabled={saving}
        help={`Leave empty unless Flamingo's identity provider in IAM uses another client ID than ${DEFAULT_WORKLOAD_AUDIENCE}.`}
      />

      <p className="text-xs text-muted-foreground">
        Before saving, Flamingo assumes the role, then encrypts and decrypts a test value with your key.
        If any step fails, nothing is saved. Once saved, new databases use your key, and existing
        databases move to it in the background.
      </p>

      {saveError && <ErrorAlert title="The key was not saved" error={saveError} />}

      <Button type="submit" disabled={saving}>
        {saving ? (
          <>
            <Loader2 className="size-4 animate-spin" />
            <span>Checking your key…</span>
          </>
        ) : (
          <span>Check and save key</span>
        )}
      </Button>
    </form>
  );
}

function FormField({
  id,
  label,
  value,
  onChange,
  placeholder,
  error,
  disabled,
  help,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  error?: string;
  disabled: boolean;
  help: string;
}) {
  const describedBy = `${id}-help${error ? ` ${id}-error` : ""}`;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        {label}
      </label>
      <Input
        id={id}
        name={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        className="font-mono text-xs sm:text-xs"
      />
      {error && (
        <p id={`${id}-error`} className="text-xs text-rose-300">
          {error}
        </p>
      )}
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        {help}
      </p>
    </div>
  );
}

function RemoveKey({ onRemoved }: { onRemoved: (config: OrgEncryptionConfig) => void }) {
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<ConsoleApiError | null>(null);

  async function confirm() {
    setRemoving(true);
    setError(null);
    const result = await callEncryption("DELETE");
    setRemoving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setOpen(false);
    onRemoved(result.config);
    toastManager.add({
      title: "Switched back to the platform key",
      description: "Databases are moving off your AWS KMS key in the background. Keep it enabled until the status shows Active.",
      type: "success",
    });
  }

  return (
    <div className="space-y-2 border-t border-border/60 pt-4">
      <div className="text-sm font-medium text-foreground">Stop using your AWS KMS key</div>
      <p className="text-xs text-muted-foreground">
        Flamingo&apos;s platform key takes over, and every database&apos;s data key is rewrapped with it.
      </p>
      <Button
        variant="outline"
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        Switch to the platform key…
      </Button>

      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!removing) setOpen(next);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Switch back to the platform key?</DialogTitle>
            <DialogDescription render={<div className="space-y-2" />}>
              <p>
                Flamingo will rewrap every database&apos;s data key with its own platform key, in the
                background. Your data is not re-encrypted.
              </p>
              <p>
                <strong className="text-foreground">Keep your AWS KMS key enabled</strong>, with its key
                policy in place, until this page shows Active. A database that has not moved yet still
                needs your key to read its secrets, OAuth tokens and identity keys.
              </p>
              <p>After that, your key no longer protects these databases, and revoking it no longer affects them.</p>
            </DialogDescription>
          </DialogHeader>
          {error && <ErrorAlert title="The key was not removed" error={error} />}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={removing} />}>Cancel</DialogClose>
            <Button variant="destructive" disabled={removing} onClick={() => void confirm()}>
              {removing ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  <span>Switching…</span>
                </>
              ) : (
                <span>Switch to the platform key</span>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Revocation() {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <LockKeyhole className="size-4 text-primary" />
          Revoking access
        </CardTitle>
        <CardDescription>
          You can cut Flamingo off from your key at any time, in AWS: disable the key or schedule its
          deletion, remove the statement from its key policy, or change or delete the role&apos;s trust
          policy.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="list-disc space-y-2 pl-5 text-sm text-muted-foreground">
          <li>
            <strong className="text-foreground">Within 5 minutes</strong> of disabling the key or changing
            its key policy (allow for KMS&apos;s own propagation delay), databases stop serving their data:
            reads, writes, queries, <code className="font-mono text-xs text-foreground">$secret</code> values,{" "}
            <code className="font-mono text-xs text-foreground">$identity</code> values, file downloads and
            uploads, and hosted pages fail with <code className="font-mono text-xs text-foreground">ENCRYPTION_KEY_ACCESS_DENIED</code>.
          </li>
          <li>
            A trust policy change only stops new sessions: credentials Flamingo already holds stay valid
            for up to 15 minutes, so allow <strong className="text-foreground">up to 20 minutes</strong>.
          </li>
          <li>Nothing falls back to plaintext: databases stay encrypted, and nothing is written meanwhile.</li>
          <li>Restoring access restores service within the same window. Nothing is lost.</li>
          <li>
            <strong className="text-foreground">Deleting the key</strong>, once its waiting period ends,
            makes everything sealed under it permanently unreadable, for Flamingo too.
          </li>
        </ul>
        <p className="mt-3 text-xs text-muted-foreground">
          <GuideLink hash="revoking-access">More about revoking access</GuideLink>
        </p>
      </CardContent>
    </Card>
  );
}

function ErrorAlert({ title, error }: { title: string; error: ConsoleApiError }) {
  return (
    <Alert variant="destructive" role="alert">
      <div className="min-w-0 space-y-1">
        <div className="font-medium">{title}</div>
        <div className="break-words">{error.message}</div>
        {error.hint && <div className="text-xs opacity-90">{error.hint}</div>}
        {error.code && <div className="font-mono text-[11px] opacity-75">{error.code}</div>}
      </div>
    </Alert>
  );
}

function GuideLink({ hash, children }: { hash?: string; children?: ReactNode }) {
  return (
    <Link
      to="/docs/$slug"
      params={{ slug: GUIDE_SLUG }}
      hash={hash}
      className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
    >
      <BookOpen className="size-3" />
      {children ?? "Encryption guide"}
    </Link>
  );
}
