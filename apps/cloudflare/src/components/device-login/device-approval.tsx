import { useState, type FormEvent } from "react";
import { errorFromResponse } from "@flamingo/protocol";
import type { DeviceLoginPageState } from "@/server/device-login-fns.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { whilePending } from "@/lib/pending.ts";

async function approve(form: FormData): Promise<string> {
  const res = await fetch("/oauth/device/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.fromEntries(form)),
  });
  if (!res.ok) throw await errorFromResponse(res);
  return ((await res.json()) as { deviceName: string }).deviceName;
}

/**
 * Signs a device in from the code its terminal shows. The code is always typed here, never taken
 * from a link: a link could come from anyone.
 */
export function DeviceApproval({ signInUrl, viewer }: DeviceLoginPageState) {
  const [submitting, setSubmitting] = useState(false);
  const [signedIn, setSignedIn] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (signedIn) {
    return (
      <p role="status" className="text-sm break-words">
        {signedIn} is signed in. You can close this page and return to your terminal.
      </p>
    );
  }

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setError(null);
    await whilePending(setSubmitting, async () => {
      try {
        setSignedIn(await approve(form));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    });
  };

  // `method="post"`: submitted before the page's script runs, the fields still stay out of the URL.
  const form = (
    <form method="post" onSubmit={onSubmit} className="space-y-3">
      <label htmlFor="user_code" className="block">
        Enter the code shown in your terminal.
      </label>
      <Input
        id="user_code"
        name="user_code"
        placeholder="XXXX-XXXX"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        required
        className="font-mono uppercase"
      />
      {viewer ? null : <CredentialFields />}
      <p className="text-xs leading-relaxed text-muted-foreground">
        The device can use Flamingo as you for up to 90 days. Approve only a sign-in that you or your agent started.
      </p>
      <Button type="submit" className="w-full" disabled={submitting || viewer?.impersonating}>
        Approve
      </Button>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </form>
  );

  if (!viewer) {
    return (
      <div className="space-y-4 text-sm">
        <Button className="w-full" render={<a href={signInUrl} />}>
          Sign in to enter your code
        </Button>
        <details className="rounded-lg border border-border p-3">
          <summary className="cursor-pointer text-xs text-muted-foreground">Or use an API key or ID token</summary>
          <div className="mt-3">{form}</div>
        </details>
      </div>
    );
  }
  return (
    <div className="space-y-4 text-sm">
      <p>
        Signed in as <strong className="font-semibold">{viewer.name}</strong> in{" "}
        <strong className="font-semibold">{viewer.orgName}</strong>.
      </p>
      {viewer.impersonating ? (
        <p role="alert" className="text-destructive">
          You cannot approve a device while impersonating. Stop impersonating first.
        </p>
      ) : null}
      {form}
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
