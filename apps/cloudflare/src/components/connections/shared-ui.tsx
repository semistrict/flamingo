import { useMemo } from "react";
import { Globe, ShieldCheck, Terminal } from "lucide-react";
import { matchProviderByHosts, type AwsOidcServiceId } from "@flamingo/protocol";
import { Badge } from "../ui/badge";
import { CopyButton } from "../copy-button";
import { ProviderIcon } from "../provider-picker";
import {
  buildAwsCliAgentInstructions,
  buildCloudflareCliAgentInstructions,
  type CloudflareCliAgentInstructionsInput,
} from "./agent-instructions";
import type { AccessRequest } from "./connection-helpers";

export { CopyButton };

export function CloudflareAgentInstructionsBanner({
  connectionName,
  mode,
  origin,
  scopes,
  accountHint,
  isRotation = false,
}: CloudflareCliAgentInstructionsInput) {
  const instructions = useMemo(
    () =>
      buildCloudflareCliAgentInstructions({
        connectionName,
        mode,
        origin,
        scopes,
        accountHint,
        isRotation,
      }),
    [accountHint, connectionName, isRotation, mode, origin, scopes],
  );

  const isOAuthMode = mode === "oauth";
  const title = isOAuthMode
    ? isRotation
      ? "Rotate OAuth secret with agent checklist"
      : "Cloudflare OAuth agent checklist"
    : isRotation
      ? "Rotate token with Cloudflare cf CLI"
      : "Mint token with Cloudflare cf CLI";
  const description = isOAuthMode
    ? "Copy the exact Redirect URI, PKCE S256 settings, and scopes for Cloudflare OAuth setup."
    : isRotation
      ? "Copy step-by-step cf CLI instructions to mint and verify a fresh scoped Account API token."
      : "Copy step-by-step cf CLI instructions for an agent to mint and verify a scoped Account API token.";

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2.5 rounded-xl border border-orange-500/35 bg-orange-500/8 px-3.5 py-2.5 text-xs">
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Terminal className="mt-0.5 size-3.5 shrink-0 text-orange-700 dark:text-orange-300" />
        <div className="min-w-0 space-y-0.5">
          <div className="font-semibold text-foreground">{title}</div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{description}</p>
        </div>
      </div>
      <CopyButton
        value={instructions}
        label="Copy agent instructions"
        copiedLabel="Copied instructions"
        className="shrink-0"
      />
    </div>
  );
}

export function AwsTrustPolicyPanel({
  issuer,
  subject,
  audience,
  trustPolicyJson,
  roleArn,
  connectionName,
  region,
  services,
  isPreview = false,
}: {
  issuer: string;
  subject: string;
  audience: string;
  trustPolicyJson: string;
  roleArn?: string;
  connectionName?: string;
  region?: string;
  services?: readonly AwsOidcServiceId[];
  isPreview?: boolean;
}) {
  const agentInstructions = useMemo(
    () =>
      buildAwsCliAgentInstructions({
        issuer,
        audience,
        subject,
        roleArn,
        connectionName,
        region,
        services,
        isPreview,
      }),
    [audience, connectionName, isPreview, issuer, region, roleArn, services, subject],
  );

  return (
    <div className="min-w-0 space-y-3 rounded-xl border border-amber-500/35 bg-amber-500/8 p-3.5 text-xs">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
          <ShieldCheck className="size-3.5 shrink-0 text-amber-700 dark:text-amber-300" />
          <span className="min-w-0">
            {isPreview ? "IAM Role Trust Policy (Preview)" : "IAM Role Trust Policy (Pinned Subject)"}
          </span>
        </div>
        {(agentInstructions || trustPolicyJson) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {agentInstructions && (
              <CopyButton
                value={agentInstructions}
                label="Copy agent instructions"
                copiedLabel="Copied instructions"
              />
            )}
            {trustPolicyJson && (
              <CopyButton
                value={trustPolicyJson}
                label="Copy IAM Trust Policy JSON"
                copiedLabel="Copied JSON"
              />
            )}
          </div>
        )}
      </div>

      <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-border/80 bg-background/85 p-2.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 text-[11px] text-muted-foreground">
            Issuer:{" "}
            <code className="break-all font-mono text-foreground">{issuer}</code>
          </span>
          <CopyButton value={issuer} label="Copy" copiedLabel="Copied" className="shrink-0" />
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 text-[11px] text-muted-foreground">
            Audience:{" "}
            <code className="break-all font-mono text-foreground">{audience}</code>
          </span>
          <CopyButton value={audience} label="Copy" copiedLabel="Copied" className="shrink-0" />
        </div>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 text-[11px] text-muted-foreground">
            Subject:{" "}
            <code className="break-all font-mono text-foreground">{subject}</code>
          </span>
          {!isPreview && (
            <CopyButton value={subject} label="Copy" copiedLabel="Copied" className="shrink-0" />
          )}
        </div>
      </div>

      {trustPolicyJson ? (
        <pre className="max-h-60 max-w-full overflow-auto rounded-lg border border-border/80 bg-background/95 p-3 font-mono text-[11px] leading-relaxed text-foreground">
          {trustPolicyJson}
        </pre>
      ) : (
        <p className="text-muted-foreground">
          Configure an HTTPS <code className="font-mono">PUBLIC_ORIGIN</code> on your Flamingo deployment to generate an AWS IAM OIDC Trust Policy JSON.
        </p>
      )}

      {isPreview && (
        <p className="text-[11px] text-muted-foreground">
          Flamingo assigns a fresh immutable connection instance ID when you save. Copy the finalized pinned policy or agent instructions from the connection card right after creating it.
        </p>
      )}
    </div>
  );
}

export function HostChips({ hosts }: { hosts: readonly string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {hosts.map((host) => (
        <code
          key={host}
          className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/85 px-2 py-0.5 font-mono text-[11px] text-foreground"
        >
          <Globe className="size-3 shrink-0 text-muted-foreground" />
          <span className="break-all">{host}</span>
        </code>
      ))}
    </div>
  );
}

function classifyPath(path: string): { kind: "exact" | "prefix" | "wildcard"; label: string } {
  if (!path.includes("*")) {
    return { kind: "exact", label: "Exact path" };
  }
  if (path.endsWith("/*") || path === "/*") {
    return { kind: "prefix", label: "Wildcard prefix (*)" };
  }
  return { kind: "wildcard", label: "Wildcard (*)" };
}

export function Permissions({ api }: Pick<AccessRequest, "api">) {
  const { auth } = api;
  if (auth.type !== "connection") return null;
  const matchedProvider = matchProviderByHosts(api.hosts);
  const hasWildcard = api.paths.some((path) => path.includes("*"));

  return (
    <div className="space-y-3 rounded-xl border border-border/85 bg-muted/30 p-3.5 text-sm [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {matchedProvider && (
            <Badge variant="secondary" className="gap-1.5 py-0.5">
              <ProviderIcon provider={matchedProvider} size="sm" className="size-4 rounded text-[9px]" />
              <span>{matchedProvider.name}</span>
            </Badge>
          )}
          {api.methods.map((method) => (
            <Badge key={method} variant="outline" className="font-mono text-[10px]">
              {method}
            </Badge>
          ))}
        </div>
      </div>

      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          Allowed {api.hosts.length === 1 ? "host" : `hosts (${api.hosts.length})`}
        </p>
        <HostChips hosts={api.hosts} />
      </div>

      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          Allowed paths
        </p>
        <div className="space-y-1.5">
          {api.paths.map((path) => {
            const classification = classifyPath(path);
            return (
              <div
                key={path}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-background/75 px-2.5 py-1.5"
              >
                <code className="font-mono text-xs text-foreground">{path}</code>
                {classification.kind === "exact" ? (
                  <Badge variant="secondary" className="px-2 py-0 text-[10px]">
                    {classification.label}
                  </Badge>
                ) : (
                  <Badge
                    variant="outline"
                    className="border-amber-500/45 bg-amber-500/12 px-2 py-0 text-[10px] text-amber-800 dark:text-amber-200"
                  >
                    {classification.label}
                  </Badge>
                )}
              </div>
            );
          })}
        </div>
        {hasWildcard && (
          <p className="text-xs text-muted-foreground">
            <code>*</code> matches one path segment. A trailing <code>/*</code> includes the parent path and all subpaths.
          </p>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        {auth.tools.length
          ? `MCP tools limited to: ${auth.tools.join(", ")} (any arguments).`
          : auth.allowedOperations?.length
            ? `RPC operations restricted to ${auth.allowedOperations.reduce((sum, rule) => sum + rule.values.length, 0)} allowlisted read-only operation(s).`
            : "Allows any query parameters and request body on the permitted methods and paths."}
      </p>

      {auth.allowedOperations && auth.allowedOperations.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
            Allowed RPC operations
          </p>
          <div className="space-y-1.5">
            {auth.allowedOperations.map((rule, idx) => (
              <div
                key={`${rule.header ?? ""}-${rule.bodyFormParam ?? ""}-${idx}`}
                className="space-y-1 rounded-lg border border-border/70 bg-background/75 p-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                  {rule.hosts?.length ? (
                    <code className="font-mono text-foreground">{rule.hosts.join(", ")}</code>
                  ) : null}
                  {rule.header ? <span>Header: <code className="font-mono">{rule.header}</code></span> : null}
                  {rule.bodyFormParam ? <span>Param: <code className="font-mono">{rule.bodyFormParam}</code></span> : null}
                </div>
                <div className="flex flex-wrap gap-1">
                  {rule.values.map((op) => (
                    <code
                      key={op}
                      className="rounded border border-border/75 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-foreground"
                    >
                      {op}
                    </code>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {auth.scopes.length > 0 && (
        <div className="space-y-1">
          <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
            Requested OAuth scopes
          </p>
          <div className="flex flex-wrap gap-1.5">
            {auth.scopes.map((scope) => (
              <code
                key={scope}
                className="rounded border border-border/75 bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
              >
                {scope}
              </code>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
