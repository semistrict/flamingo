import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, BookOpen, FileText, KeyRound, Loader2, ShieldCheck, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

import type { PublicSignInInfo } from "@/server/console-fns.ts";

interface LandingViewProps {
  origin: string;
  signIn: PublicSignInInfo;
}

export function LandingView({ origin, signIn }: LandingViewProps) {
  const [signingIn, setSigningIn] = useState(false);
  const providerLabel = signIn.name;
  const idpDescription =
    signIn.id === "bouncer"
      ? "Sign in to your organization with a link sent to your email."
      : signIn.configured
        ? `Sign in to your organization with ${providerLabel}.`
        : "Sign in with an API key, device login, or your organization's OIDC provider.";

  return (
    <div className="min-h-screen">
      {signingIn && (
        <div className="animate-flamingo-progress fixed inset-x-0 top-0 z-50 h-0.5" />
      )}

      <div className="mx-auto max-w-5xl px-4 pt-6 pb-16 sm:px-5 sm:pt-7">
        <header className="mb-8 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-5 sm:gap-4">
          <div className="flex items-center gap-2.5 text-lg font-bold tracking-tight">
            <span className="text-xl" aria-hidden="true">
              🦩
            </span>
            <span>Flamingo</span>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
            <Button variant="outline" render={<Link to="/docs" />}>
              <BookOpen className="size-4" />
              <span>Docs</span>
            </Button>
            <Button variant="outline" render={<a href="/llms.txt" />}>
              <FileText className="size-4" />
              <span>llms.txt</span>
            </Button>
            {signIn.configured && (
              <Button
                disabled={signingIn}
                render={
                  <a
                    href="/auth/login"
                    onClick={() => setSigningIn(true)}
                  />
                }
              >
                {signingIn ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>{`Redirecting to ${providerLabel}…`}</span>
                  </>
                ) : (
                  <>
                    <span>{`Sign in with ${providerLabel}`}</span>
                    <ArrowRight className="size-4" />
                  </>
                )}
              </Button>
            )}
          </div>
        </header>

        <Card className="mb-5 border-border/90 bg-card/90 p-5 sm:p-7">
          <div className="space-y-4">
            <h1 className="max-w-2xl text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
              A shared backend for apps and agents
            </h1>
            <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">
              Store documents and files, publish live sites, and give agents access through MCP.
              Set Security Rules to control what each person and agent can read or change.
            </p>
            <div className="flex flex-wrap items-center gap-2.5 pt-2">
              {signIn.configured && (
                <Button
                  size="lg"
                  disabled={signingIn}
                  render={
                    <a
                      href="/auth/login"
                      onClick={() => setSigningIn(true)}
                    />
                  }
                >
                  {signingIn ? (
                    <>
                      <Loader2 className="size-4 animate-spin" />
                      <span>{`Redirecting to ${providerLabel}…`}</span>
                    </>
                  ) : (
                    <>
                      <span>{`Sign in with ${providerLabel}`}</span>
                      <ArrowRight className="size-4" />
                    </>
                  )}
                </Button>
              )}
              <Button size="lg" variant="outline" render={<Link to="/docs" />}>
                <BookOpen className="size-4" />
                <span>Read Docs</span>
              </Button>
              <Button size="lg" variant="outline" render={<a href="/llms.txt" />}>
                /llms.txt
              </Button>
              <Button
                size="lg"
                variant="outline"
                render={<a href="/.well-known/oauth-protected-resource/mcp" />}
              >
                <KeyRound className="size-4" />
                <span>OAuth 2.1 Metadata</span>
              </Button>
            </div>
          </div>
        </Card>

        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Terminal className="size-4 text-primary" />
                Endpoints
              </CardTitle>
              <CardDescription>
                Connect your app or agent, or open a hosted site.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <pre className="overflow-x-auto rounded-lg border border-border bg-background/85 p-3 font-mono text-[11.5px] leading-6 text-foreground/90">
{`RPC   : ${origin}/rpc
MCP   : ${origin}/mcp
Sites : ${origin}/sites/:orgId/:dbId/
Docs  : ${origin}/docs (${origin}/llms.txt)`}
              </pre>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <ShieldCheck className="size-4 text-emerald-400" />
                Identity Provider
              </CardTitle>
              <CardDescription>
                {idpDescription}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <pre className="overflow-x-auto rounded-lg border border-border bg-background/85 p-3 font-mono text-xs leading-6 text-foreground/90">
{`Issuer   : ${signIn.issuer || "(not configured)"}
Audience : ${origin}
Login    : ${origin}/auth/login`}
              </pre>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
