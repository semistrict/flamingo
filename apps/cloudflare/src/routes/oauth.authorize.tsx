import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Loader2, ShieldAlert, ShieldCheck } from "lucide-react";
import { getOAuthAuthorizeState } from "@/server/oauth-fns.ts";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export const Route = createFileRoute("/oauth/authorize")({
  loader: () => getOAuthAuthorizeState(),
  head: () => ({
    meta: [{ title: "Authorize Flamingo MCP" }],
  }),
  component: OAuthAuthorizePage,
});

function OAuthAuthorizePage() {
  const data = Route.useLoaderData();
  const [submitting, setSubmitting] = useState(false);
  const isImpersonating = Boolean(data.session?.impersonating);

  return (
    <div className="min-h-screen">
      {submitting && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

      <main className="mx-auto flex min-h-screen max-w-md items-center justify-center px-5 py-12">
        <Card className="w-full">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <span aria-hidden="true">🦩</span>
              <span>Authorize Flamingo MCP</span>
            </CardTitle>
            <CardDescription className="leading-relaxed break-words">
              {data.clientName ? (
                <>
                  <strong className="font-semibold text-foreground">{data.clientName}</strong>{" "}
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all text-muted-foreground">
                    {data.clientId}
                  </code>
                </>
              ) : (
                <>
                  Client{" "}
                  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all text-foreground">
                    {data.clientId}
                  </code>
                </>
              )}{" "}
              requests access to organization{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all text-foreground">
                {data.orgId || "(your org)"}
              </code>{" "}
              with scopes{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all text-foreground">
                {data.scope}
              </code>
              .
            </CardDescription>
          </CardHeader>

          <CardContent className="space-y-4">
            {data.redirectUri ? (
              data.redirectValid && data.redirectOrigin ? (
                <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  Redirecting to{" "}
                  <code className="font-mono font-medium break-all text-foreground">
                    {data.redirectOrigin}
                  </code>
                </div>
              ) : (
                <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  Invalid redirect URI — only HTTPS or loopback HTTP callbacks are allowed.
                </div>
              )
            ) : null}

            {data.session ? (
              <div className="rounded-lg border border-border bg-background/80 p-3 text-sm">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <ShieldCheck className="size-4 text-emerald-600 dark:text-emerald-400" />
                  <span>
                    {`Signed in via ${data.signIn.name} as ${data.session.name ?? data.session.username ?? data.session.bouncerSub}`}
                  </span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  Organization:{" "}
                  <code className="font-mono text-foreground">{data.orgId}</code>
                </div>
              </div>
            ) : (
              <Button
                className="w-full"
                disabled={submitting}
                render={
                  <a href={data.loginUrl} onClick={() => setSubmitting(true)} />
                }
              >
                {submitting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>{`Redirecting to ${data.signIn.name}…`}</span>
                  </>
                ) : (
                  <span>{`Sign in with ${data.signIn.name} to Approve`}</span>
                )}
              </Button>
            )}

            {isImpersonating ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs text-amber-950 dark:text-amber-100"
              >
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-300" />
                <span>
                  OAuth consent cannot be approved while impersonating. Stop impersonating first to authorize this client.
                </span>
              </div>
            ) : null}

            <form
              method="POST"
              action="/oauth/authorize"
              onSubmit={(event) => {
                if (isImpersonating) {
                  event.preventDefault();
                  return;
                }
                setSubmitting(true);
              }}
              className="space-y-3"
            >
              <input type="hidden" name="org_id" value={data.orgId} />
              <input type="hidden" name="client_id" value={data.clientId} />
              <input type="hidden" name="redirect_uri" value={data.redirectUri} />
              <input type="hidden" name="state" value={data.state} />
              <input type="hidden" name="scope" value={data.scope} />
              <input type="hidden" name="code_challenge" value={data.codeChallenge} />
              <input
                type="hidden"
                name="code_challenge_method"
                value={data.codeChallengeMethod}
              />

              {data.session ? (
                <Button
                  type="submit"
                  className="w-full"
                  disabled={
                    submitting ||
                    isImpersonating ||
                    (Boolean(data.redirectUri) && !data.redirectValid)
                  }
                >
                  {submitting ? (
                    <>
                      <Loader2 className="size-4 animate-spin" />
                      <span>Authorizing…</span>
                    </>
                  ) : (
                    <span>Approve MCP Access</span>
                  )}
                </Button>
              ) : (
                <details className="rounded-lg border border-border/80 bg-background/50 p-3">
                  <summary className="cursor-pointer text-xs text-muted-foreground">
                    Or authorize with an API key / OIDC token
                  </summary>
                  <div className="mt-3 space-y-2.5">
                    <Input
                      type="password"
                      name="user_token"
                      placeholder="Bearer token or API key"
                    />
                    <Button
                      type="submit"
                      variant="outline"
                      className="w-full"
                      disabled={submitting || (Boolean(data.redirectUri) && !data.redirectValid)}
                    >
                      Approve with Token
                    </Button>
                  </div>
                </details>
              )}
            </form>
          </CardContent>
        </Card>
      </main>
    </div>
  );
}
