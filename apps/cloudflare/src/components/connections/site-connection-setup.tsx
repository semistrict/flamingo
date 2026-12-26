import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { Activity, CheckCircle2, ExternalLink, Loader2 } from "lucide-react";
import type { ThemeAppearance } from "@flamingo/protocol";
import { applyDocumentAppearance } from "@/components/appearance-toggle";
import { readShellMessage, toMessage, type SetupFormMessage } from "@/lib/connection-setup-frame.ts";
import { whilePending } from "@/lib/pending.ts";
import type { SiteConnectionSetupState } from "@/server/connection-setup-fns.ts";
import type { AwsOidcSummary } from "@/dos/connections.ts";
import { ConnectionSetup } from "../connection-setup";
import { Button } from "../ui/button";
import { changeConnections, discoverIssuer, SUBTLE_CLASS, testConnection, type ConnectionTestResult } from "./panel-shared";
import { AwsTrustPolicyPanel } from "./shared-ui";
import { TestStatusPill } from "./test-status-pill";

type NeededSetup = Extract<SiteConnectionSetupState, { status: "needed" }>;

/** To the shell around this page. It says nothing secret, and the page's headers let only Flamingo frame it. */
function tellShell(message: SetupFormMessage): void {
  if (window.parent !== window) window.parent.postMessage(toMessage(message), "*");
}

/** Looks the way the shell says, and keeps it told how high the page would like to be. */
function useShell(content: RefObject<HTMLElement | null>, footer: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const resized = new ResizeObserver(() => {
      const height = (content.current?.offsetHeight ?? 0) + (footer.current?.offsetHeight ?? 0);
      tellShell({ event: "height", height });
    });
    const onMessage = ({ source, data }: MessageEvent) => {
      const message = source === window.parent ? readShellMessage(data) : null;
      if (!message) return;
      applyDocumentAppearance(message.appearance satisfies ThemeAppearance);
      // Shown only from its first height on, so it is never seen in the wrong colors.
      for (const part of [content.current, footer.current]) if (part) resized.observe(part);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // An open menu or select closes on Escape first.
      if (event.key === "Escape" && !event.defaultPrevented) tellShell({ event: "cancel" });
    };
    window.addEventListener("message", onMessage);
    window.addEventListener("keydown", onKeyDown);
    tellShell({ event: "ready" });
    return () => {
      resized.disconnect();
      window.removeEventListener("message", onMessage);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [content, footer]);
}

function CancelButton({ disabled }: { disabled?: boolean }) {
  return (
    <Button type="button" variant="ghost" disabled={disabled} onClick={() => tellShell({ event: "cancel" })}>
      Cancel
    </Button>
  );
}

/** One step of the setup: what it shows scrolls, and its buttons stay in view. */
function Step({
  children,
  buttons,
  onSubmit,
}: {
  children: ReactNode;
  buttons: ReactNode;
  onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  const footer = useRef<HTMLDivElement>(null);
  useShell(content, footer);
  return (
    <form
      className="flex h-dvh min-w-0 flex-col [overflow-wrap:anywhere]"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit?.(event);
      }}
    >
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
        <div ref={content} className="min-w-0 space-y-4 px-4.5 py-4">
          {children}
        </div>
      </div>
      <div
        ref={footer}
        className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/80 px-4.5 py-3"
      >
        {buttons}
      </div>
    </form>
  );
}

function ErrorNote({ children }: { children: string }) {
  return (
    <p role="alert" className="text-sm text-destructive">
      {children}
    </p>
  );
}

/** AWS lets nobody assume the role until its trust policy names the connection, which has a name only now. */
function TrustPolicyStep({ setup, policy, onDone }: { setup: NeededSetup; policy: AwsOidcSummary; onDone: () => void }) {
  const { session, request } = setup;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConnectionTestResult>();
  const test = () =>
    whilePending(setTesting, async () => {
      setResult(await testConnection(session, { name: request.name }));
    });
  return (
    <Step
      buttons={
        <>
          <Button type="button" variant="outline" disabled={testing} onClick={() => void test()}>
            {testing ? <Loader2 className="size-3.5 animate-spin" /> : <Activity className="size-3.5" />}
            <span>{testing ? "Testing…" : "Test"}</span>
          </Button>
          <Button type="button" onClick={onDone}>
            Review access
          </Button>
        </>
      }
    >
      <p className="text-sm">
        The connection is saved. Put this trust policy on your IAM role so that AWS accepts it, then test it.
      </p>
      <AwsTrustPolicyPanel {...policy} connectionName={request.name} />
      {result && <TestStatusPill result={result} />}
    </Step>
  );
}

function SetupStep({ setup, onSaved }: { setup: NeededSetup; onSaved: (policy: AwsOidcSummary | undefined) => void }) {
  const { session, origin, workloadIssuer, request } = setup;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = (event: FormEvent<HTMLFormElement>) => {
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    setError("");
    void whilePending(setBusy, async () => {
      try {
        onSaved((await changeConnections<{ awsOidc?: AwsOidcSummary }>(session, "create", fields)).awsOidc);
      } catch (err) {
        setError((err as Error).message);
      }
    });
  };
  return (
    <Step
      onSubmit={submit}
      buttons={
        <>
          <CancelButton disabled={busy} />
          <Button type="submit" disabled={busy}>
            {busy && <Loader2 className="size-4 animate-spin" />}
            <span>Create and review access</span>
          </Button>
        </>
      }
    >
      <ConnectionSetup
        request={request}
        origin={origin}
        orgId={session.orgId}
        workloadIssuer={workloadIssuer}
        onDiscoverIssuer={(issuer) => discoverIssuer(session, issuer)}
      />
      {error && <ErrorNote>{error}</ErrorNote>}
    </Step>
  );
}

function SavedStep() {
  useEffect(() => tellShell({ event: "saved" }), []);
  return (
    <Step buttons={null}>
      <p className={`flex items-center gap-2 ${SUBTLE_CLASS}`}>
        <CheckCircle2 className="size-4 shrink-0" />
        <span>This connection is set up. Go back to the site to approve its access.</span>
      </p>
    </Step>
  );
}

/** Sets up the connection a site asks for, inside the dialog where it asks (`browser/shell/connection-setup.ts`). */
export function SiteConnectionSetup({ state }: { state: SiteConnectionSetupState }) {
  const [saved, setSaved] = useState(false);
  const [policy, setPolicy] = useState<AwsOidcSummary>();

  if (saved || state.status === "exists") return <SavedStep />;
  if (state.status !== "needed") {
    const signedOut = state.status === "signed_out";
    return (
      <Step
        buttons={
          <>
            <CancelButton />
            <Button
              nativeButton={false}
              render={<a href="/console/settings/connections" target="_blank" rel="noopener noreferrer" />}
            >
              <span>{signedOut ? "Sign in to Flamingo" : "Open Settings"}</span>
              <ExternalLink className="size-3.5" />
            </Button>
          </>
        }
      >
        <ErrorNote>{signedOut ? "Sign in to Flamingo to set up this connection." : state.message}</ErrorNote>
      </Step>
    );
  }
  if (policy) return <TrustPolicyStep setup={state} policy={policy} onDone={() => setSaved(true)} />;
  return (
    <SetupStep
      setup={state}
      onSaved={(next) => {
        if (next) setPolicy(next);
        else setSaved(true);
      }}
    />
  );
}
