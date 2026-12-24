import { ExternalLink, FileText, Loader2, LogOut, Shield, Sparkles, Terminal } from "lucide-react";
import type { ConsoleOverview, PublicSessionUser } from "@/server/console-fns.ts";
import { CopyButton } from "@/components/copy-button";
import { CopyableId } from "@/components/copyable-id";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { sessionRefreshSettled } from "@/lib/session-refresh.ts";

export function ConnectMcpPanel({
  origin,
  issuer,
}: {
  origin: string;
  issuer: string;
}) {
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary" />
            MCP Endpoint
          </CardTitle>
          <CardDescription>
            Connect any OAuth 2.1 MCP coding or chat agent directly to this organization.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/70 px-3 py-2">
            <code className="min-w-0 flex-1 font-mono text-xs break-all text-foreground">
              {origin}/mcp
            </code>
            <CopyButton value={`${origin}/mcp`} label="Copy URL" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton
              value={`claude mcp add --transport http flamingo ${origin}/mcp`}
              label="Copy Claude Code command"
            />
          </div>
          <div className="space-y-1 pt-1 text-xs text-muted-foreground">
            <div className="break-all">
              RPC URL: <code className="font-mono text-foreground">{origin}/rpc</code>
            </div>
            {issuer && (
              <div className="break-words">
                OAuth 2.1 Issuer:{" "}
                <code className="font-mono break-all text-foreground">{issuer}</code>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Terminal className="size-4 text-primary" />
            Flamingo CLI
          </CardTitle>
          <CardDescription>
            Run with npx and Node.js 22 or newer to push sites, watch live streams, and read the
            bundled guides.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <pre className="overflow-x-auto rounded-lg border border-border bg-background/85 p-3 font-mono text-xs leading-6 text-foreground/90">
            {`npx @semistrict/flamingo login --server ${origin}
npx @semistrict/flamingo skill`}
          </pre>
          <div className="flex flex-wrap items-center gap-2">
            <CopyButton
              value={`npx @semistrict/flamingo login --server ${origin}`}
              label="Copy login command"
            />
            <Button variant="outline" size="sm" render={<a href="/llms.txt" />}>
              <FileText className="size-3.5" />
              <span>/llms.txt</span>
            </Button>
            <Button variant="outline" size="sm" render={<a href="/auth/me" />}>
              <ExternalLink className="size-3.5" />
              <span>Inspect /auth/me</span>
            </Button>
          </div>
        </CardContent>
      </Card>
    </>
  );
}

export function AccountUsagePanel({
  overview,
  session,
  providerName = "Identity Provider",
  quotaPct,
  signingOut,
  onSignOut,
}: {
  overview: ConsoleOverview;
  session: PublicSessionUser;
  providerName?: string;
  quotaPct: number;
  signingOut: boolean;
  onSignOut: () => void;
}) {
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-primary" />
            Quota &amp; Usage
          </CardTitle>
          <CardDescription>
            Operation units used in <strong className="text-foreground">{overview.name}</strong>.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              <strong className="text-foreground">
                {overview.quota.opsUsed.toLocaleString()}
              </strong>{" "}
              / {overview.quota.opsLimit.toLocaleString()} ops
            </span>
            <span className="font-mono">{quotaPct}%</span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${Math.max(quotaPct, 2)}%` }}
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Shield className="size-4 text-primary" />
            Identity &amp; Session
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm text-muted-foreground">
          <div>
            Signed in as{" "}
            <strong className="text-foreground">
              {session.name ?? session.username ?? session.bouncerSub}
            </strong>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span>Org ID:</span>
            <CopyableId value={overview.orgId} label="org ID" className="text-foreground" />
          </div>
          {session.bouncerOrgId && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span>{providerName} Org ID:</span>
              <CopyableId
                value={session.bouncerOrgId}
                label={`${providerName} org ID`}
                className="text-foreground"
              />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span>User ID:</span>
            <CopyableId value={session.userId} label="user ID" className="text-foreground" />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span>{providerName} Subject:</span>
            <CopyableId
              value={session.bouncerSub}
              label={`${providerName} subject`}
              className="text-foreground"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <span>Roles:</span>
            {session.roles.map((r) => (
              <Badge key={r} variant="secondary" className="font-mono text-[11px]">
                {r}
              </Badge>
            ))}
          </div>
          <div className="pt-3">
            <Button
              variant="outline"
              size="sm"
              disabled={signingOut}
              render={
                <a
                  href="/auth/logout"
                  onClick={(event) => {
                    event.preventDefault();
                    onSignOut();
                    void sessionRefreshSettled().then(() => window.location.assign("/auth/logout"));
                  }}
                />
              }
            >
              {signingOut ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  <span>Signing out…</span>
                </>
              ) : (
                <>
                  <LogOut className="size-3.5" />
                  <span>Sign out</span>
                </>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>
    </>
  );
}
