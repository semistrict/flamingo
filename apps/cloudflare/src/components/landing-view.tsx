import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, BookOpen, FileText, KeyRound, Loader2, ShieldCheck, Terminal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

interface LandingViewProps {
  origin: string;
  bouncerIssuer: string;
}

export function LandingView({ origin, bouncerIssuer }: LandingViewProps) {
  const [signingIn, setSigningIn] = useState(false);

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
            <Badge>Cloudflare 4-DO</Badge>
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
                  <span>Redirecting to Bouncer…</span>
                </>
              ) : (
                <>
                  <span>Sign in with Bouncer</span>
                  <ArrowRight className="size-4" />
                </>
              )}
            </Button>
          </div>
        </header>

        <Card className="mb-5 border-border/90 bg-card/90 p-5 sm:p-7">
          <div className="space-y-4">
            <Badge
              variant="outline"
              className="max-w-full w-fit border-primary/35 whitespace-normal leading-snug text-pink-200"
            >
              TanStack Start · SQLite Durable Objects · Cap&apos;n Web · MCP OAuth 2.1
            </Badge>
            <h1 className="max-w-2xl text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
              Agent-native backend-as-a-service on SQLite Durable Objects
            </h1>
            <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">
              Schemaless nested collections, Security Rules, hibernating LiveQuery WebSockets,
              R2 assets, unforgeable{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                $identity
              </code>{" "}
              provenance tokens,{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                $dbRef
              </code>{" "}
              cross-database links, hosted{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
                flamingo:pages
              </code>{" "}
              static sites, and OAuth 2.1 MCP — authenticated via{" "}
              <a
                href={bouncerIssuer}
                className="text-primary underline-offset-4 hover:underline"
              >
                Bouncer
              </a>
              .
            </p>
            <div className="flex flex-wrap items-center gap-2.5 pt-2">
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
                    <span>Redirecting to Bouncer…</span>
                  </>
                ) : (
                  <>
                    <span>Sign in with Bouncer</span>
                    <ArrowRight className="size-4" />
                  </>
                )}
              </Button>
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
                Deterministic prefix-routed Workers RPC, MCP, and hosted sites.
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
                Passwordless magic-link login &amp; org-scoped pairwise identity via Bouncer OIDC.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <pre className="overflow-x-auto rounded-lg border border-border bg-background/85 p-3 font-mono text-xs leading-6 text-foreground/90">
{`Issuer   : ${bouncerIssuer}
Audience : ${origin}
Login    : ${origin}/auth/login`}
              </pre>
            </CardContent>
          </Card>
        </div>

        <footer className="mt-10 flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-5 text-xs text-muted-foreground">
          <span>Flamingo — Agent-native document BaaS on Cloudflare Durable Objects</span>
          <div className="flex items-center gap-4">
            <Link to="/docs" className="transition-colors hover:text-foreground">
              Docs
            </Link>
            <Link to="/privacy" className="transition-colors hover:text-foreground">
              Privacy Policy
            </Link>
          </div>
        </footer>
      </div>
    </div>
  );
}
