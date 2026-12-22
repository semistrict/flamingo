import { useState, type FormEvent } from "react";
import { errorFromResponse } from "@flamingo/protocol";
import type { DeviceLoginPageState, DeviceLoginRequest } from "@/server/device-login-fns.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Decision = "approve" | "deny";
type Outcome = "approved" | "denied";

async function submitDecision(request: DeviceLoginRequest, action: Decision, form: FormData): Promise<Outcome> {
  const res = await fetch("/oauth/device", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...Object.fromEntries(form), user_code: request.userCode, action }),
  });
  if (!res.ok) throw await errorFromResponse(res);
  return ((await res.json()) as { status: Outcome }).status;
}

/** Shows which device asks for access, and lets the viewer approve or refuse it. */
export function DeviceApproval({
  request,
  signInUrl,
  viewer,
}: Pick<DeviceLoginPageState, "signInUrl" | "viewer"> & { request: DeviceLoginRequest }) {
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (outcome) {
    return (
      <p role="status" className="text-sm">
        {outcome === "approved"
          ? `${request.deviceName} is signed in. You can close this page and return to your terminal.`
          : `You refused the sign-in. ${request.deviceName} has no access.`}
      </p>
    );
  }

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const form = new FormData(event.currentTarget);
    setSubmitting(true);
    setError(null);
    try {
      setOutcome(await submitDecision(request, button?.value === "deny" ? "deny" : "approve", form));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4 text-sm">
      <p>
        <strong className="font-semibold break-words">{request.deviceName}</strong> wants to use Flamingo as you.
      </p>
      <div className="rounded-lg border border-border bg-muted/40 p-3 text-center">
        <div className="font-mono text-2xl tracking-widest">{request.userCode}</div>
        <p className="mt-1 text-xs text-muted-foreground">
          Approve only if you started this sign-in and your terminal shows the same code.
        </p>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        The device name is self-reported. Access lasts up to 90 days and covers those of these permissions you hold:{" "}
        <span className="font-mono text-foreground">{request.scopes.join(", ")}</span>
      </p>

      {viewer ? (
        <p>
          Signed in as <strong className="font-semibold">{viewer.name}</strong> in{" "}
          <strong className="font-semibold">{viewer.orgName}</strong>.
        </p>
      ) : signInUrl ? (
        <Button className="w-full" render={<a href={signInUrl} />}>
          Sign in to approve
        </Button>
      ) : null}
      {viewer?.impersonating ? (
        <p role="alert" className="text-destructive">
          You cannot approve a device while impersonating. Stop impersonating first.
        </p>
      ) : null}

      <form onSubmit={onSubmit} className="space-y-3">
        {viewer ? (
          <DecisionButtons disabled={submitting || viewer.impersonating} />
        ) : signInUrl ? (
          <details className="rounded-lg border border-border p-3">
            <summary className="cursor-pointer text-xs text-muted-foreground">Or use an API key or ID token</summary>
            <div className="mt-3 space-y-3">
              <CredentialFields />
              <DecisionButtons disabled={submitting} />
            </div>
          </details>
        ) : (
          <>
            <CredentialFields />
            <DecisionButtons disabled={submitting} />
          </>
        )}
        {error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : null}
      </form>
    </div>
  );
}

function CredentialFields() {
  return (
    <>
      <Input type="password" name="user_token" aria-label="API key or ID token" placeholder="API key or ID token" autoComplete="off" required />
      <Input name="org_id" aria-label="Organization ID" placeholder="Organization ID (only for an ID token)" autoComplete="off" />
    </>
  );
}

function DecisionButtons({ disabled }: { disabled: boolean }) {
  return (
    <div className="flex gap-2">
      <Button type="submit" name="action" value="approve" className="flex-1" disabled={disabled}>
        Approve
      </Button>
      <Button type="submit" name="action" value="deny" variant="outline" className="flex-1" disabled={disabled}>
        Refuse
      </Button>
    </div>
  );
}
