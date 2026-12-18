import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  Info,
  KeyRound,
  Layers,
  Link2,
  Loader2,
  Lock,
  Plus,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  awsOidcDerivedHosts,
  AWS_OIDC_DEFAULT_AUDIENCE,
  AWS_OIDC_DEFAULT_DURATION_SECONDS,
  findProviderById,
  matchProviderByHosts,
  type AwsOidcServiceId,
  type ConnectionChange,
  type ConnectionRegistration as Registration,
  type DiscoveredOAuthMetadata,
  type OAuthGrantType,
  type OAuthTokenAuthMethod,
  type Provider,
  type ProviderBundle,
} from "@flamingo/protocol";
import {
  AWS_SERVICES,
  buildAwsOidcTrustPolicy,
  parseAwsIamRoleArn,
  partitionForAwsRegion,
} from "@flamingo/core";
import type { ConnectionsDashboard } from "@/sites/connections";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { SelectField } from "./ui/select";
import { Switch } from "./ui/switch";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { CopyButton } from "./copy-button";
import {
  getProviderPresentation,
  ProviderIcon,
  ProviderPicker,
} from "./provider-picker";

export type AccessRequest = ConnectionsDashboard["requests"][number];

export const kinds: Record<Registration["kind"], string> = {
  oauth2: "OAuth 2.0",
  bearer: "Bearer token",
  basic: "HTTP Basic",
  header: "Header",
  headers: "Multiple headers",
  query: "Query parameter",
  aws_oidc: "AWS OIDC (Keyless)",
};

export const AWS_REGION_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "us-east-1", label: "us-east-1 (N. Virginia)" },
  { value: "us-east-2", label: "us-east-2 (Ohio)" },
  { value: "us-west-1", label: "us-west-1 (N. California)" },
  { value: "us-west-2", label: "us-west-2 (Oregon)" },
  { value: "eu-west-1", label: "eu-west-1 (Ireland)" },
  { value: "eu-west-2", label: "eu-west-2 (London)" },
  { value: "eu-central-1", label: "eu-central-1 (Frankfurt)" },
  { value: "eu-north-1", label: "eu-north-1 (Stockholm)" },
  { value: "ap-southeast-1", label: "ap-southeast-1 (Singapore)" },
  { value: "ap-southeast-2", label: "ap-southeast-2 (Sydney)" },
  { value: "ap-northeast-1", label: "ap-northeast-1 (Tokyo)" },
  { value: "ca-central-1", label: "ca-central-1 (Canada)" },
  { value: "sa-east-1", label: "sa-east-1 (Sao Paulo)" },
  { value: "us-gov-west-1", label: "us-gov-west-1 (GovCloud West)" },
  { value: "us-gov-east-1", label: "us-gov-east-1 (GovCloud East)" },
  { value: "cn-north-1", label: "cn-north-1 (Beijing)" },
  { value: "cn-northwest-1", label: "cn-northwest-1 (Ningxia)" },
];

const AWS_PICKER_SERVICES: readonly AwsOidcServiceId[] = [
  "s3",
  "monitoring",
  "logs",
  "ce",
  "lambda",
  "dynamodb",
  "ec2",
  "ecs",
  "sqs",
  "sts",
];

const DEFAULT_AWS_OIDC_SERVICES: readonly AwsOidcServiceId[] = [
  "s3",
  "monitoring",
  "logs",
  "ce",
  "lambda",
  "ec2",
];

function inferAwsRegionFromHosts(hosts?: readonly string[]): string {
  for (const host of hosts ?? []) {
    const match = /\.([a-z]{2}(?:-[a-z]+)+-\d+)\.amazonaws\.com(?:\.cn)?$/i.exec(host);
    if (match?.[1]) return match[1].toLowerCase();
  }
  return "us-east-1";
}

function inferAwsServicesFromHosts(hosts?: readonly string[]): AwsOidcServiceId[] {
  const found = new Set<AwsOidcServiceId>();
  for (const host of hosts ?? []) {
    const lower = host.toLowerCase();
    if (lower === "s3.amazonaws.com" || /(?:^|\.)s3\.(?:dualstack\.)?[a-z]{2}-/.test(lower)) {
      found.add("s3");
      continue;
    }
    const prefix = lower.split(".")[0];
    if (prefix && (AWS_PICKER_SERVICES as readonly string[]).includes(prefix)) {
      found.add(prefix as AwsOidcServiceId);
    }
  }
  return found.size > 0 ? [...found] : [...DEFAULT_AWS_OIDC_SERVICES];
}

export interface AwsCliAgentInstructionsInput {
  issuer: string;
  audience: string;
  subject: string;
  roleArn?: string;
  connectionName?: string;
  region?: string;
  services?: readonly AwsOidcServiceId[];
  isPreview?: boolean;
}

function shSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildAwsCliAgentInstructions(input: AwsCliAgentInstructionsInput): string {
  const issuer = input.issuer.trim().replace(/\/+$/, "");
  if (!issuer.startsWith("https://")) return "";

  let parsedIssuer: URL;
  try {
    parsedIssuer = new URL(issuer);
  } catch {
    return "";
  }
  if (parsedIssuer.protocol !== "https:") return "";

  const issuerHost = parsedIssuer.hostname;
  const issuerPort = parsedIssuer.port || "443";
  const trimmedPath = parsedIssuer.pathname.replace(/\/+$/, "");
  const issuerProvider = `${parsedIssuer.host}${trimmedPath}`;

  const audience = input.audience.trim() || AWS_OIDC_DEFAULT_AUDIENCE;
  const subject = input.subject.trim();
  const trimmedRoleArn = input.roleArn?.trim() ?? "";
  const parsedRole = trimmedRoleArn ? parseAwsIamRoleArn(trimmedRoleArn) : null;
  const roleName = parsedRole?.roleName || "flamingo-ops-readonly";
  const rolePath =
    parsedRole && parsedRole.rolePathAndName.includes("/")
      ? `/${parsedRole.rolePathAndName.slice(0, parsedRole.rolePathAndName.lastIndexOf("/") + 1)}`
      : "";
  const connectionName = input.connectionName?.trim() || "aws";
  const region = input.region?.trim() || "us-east-1";
  const services = input.services?.length ? input.services : DEFAULT_AWS_OIDC_SERVICES;
  const isPreview = Boolean(input.isPreview);

  const createRolePathFlag = rolePath ? ` \\\n    --path ${shSingleQuote(rolePath)}` : "";

  const baseLines = [
    `set -euo pipefail`,
    ``,
    `ISSUER=${shSingleQuote(issuer)}`,
    `ISSUER_HOST=${shSingleQuote(issuerHost)}`,
    `ISSUER_PORT=${shSingleQuote(issuerPort)}`,
    `ISSUER_PROVIDER=${shSingleQuote(issuerProvider)}`,
    `AUDIENCE=${shSingleQuote(audience)}`,
    `ROLE_NAME=${shSingleQuote(roleName)}`,
  ];

  if (!isPreview) {
    baseLines.push(`SUBJECT=${shSingleQuote(subject)}`);
  }

  baseLines.push(
    ``,
    `# 1. Verify active AWS CLI identity and resolve account ID + partition`,
    `CALLER_ARN=$(aws sts get-caller-identity --query Arn --output text)`,
    `ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)`,
    `PARTITION=$(printf '%s' "$CALLER_ARN" | cut -d: -f2)`,
    `OIDC_ARN="arn:\${PARTITION}:iam::\${ACCOUNT_ID}:oidc-provider/\${ISSUER_PROVIDER}"`,
    ``,
    `# 2. Ensure the Flamingo OIDC Identity Provider exists (idempotent)`,
    `if aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$OIDC_ARN" >/dev/null 2>&1; then`,
    `  aws iam add-client-id-to-open-id-connect-provider \\`,
    `    --open-id-connect-provider-arn "$OIDC_ARN" \\`,
    `    --client-id "$AUDIENCE" 2>/dev/null || true`,
    `else`,
    `  THUMBPRINT=$(openssl s_client -servername "$ISSUER_HOST" -connect "\${ISSUER_HOST}:\${ISSUER_PORT}" -showcerts </dev/null 2>/dev/null \\`,
    `    | awk '/BEGIN CERTIFICATE/{c=""} {c=c $0 "\\n"} /END CERTIFICATE/{last=c} END{printf "%s", last}' \\`,
    `    | openssl x509 -fingerprint -noout -sha1 \\`,
    `    | cut -d= -f2 | tr -d ':' | tr '[:upper:]' '[:lower:]')`,
    `  aws iam create-open-id-connect-provider \\`,
    `    --url "$ISSUER" \\`,
    `    --client-id-list "$AUDIENCE" \\`,
    `    --thumbprint-list "$THUMBPRINT"`,
    `fi`,
  );

  if (isPreview) {
    const script = [
      ...baseLines,
      ``,
      `# 3. Create IAM role with a temporary self-locked trust policy (pinned right after saving in Flamingo)`,
      `TEMP_TRUST_POLICY=$(cat <<EOF`,
      `{`,
      `  "Version": "2012-10-17",`,
      `  "Statement": [`,
      `    {`,
      `      "Effect": "Allow",`,
      `      "Principal": { "Federated": "\${OIDC_ARN}" },`,
      `      "Action": "sts:AssumeRoleWithWebIdentity",`,
      `      "Condition": {`,
      `        "StringEquals": {`,
      `          "\${ISSUER_PROVIDER}:aud": "\${AUDIENCE}",`,
      `          "\${ISSUER_PROVIDER}:sub": "pending-flamingo-connection-pin"`,
      `        }`,
      `      }`,
      `    }`,
      `  ]`,
      `}`,
      `EOF`,
      `)`,
      ``,
      `if ! aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then`,
      `  aws iam create-role \\`,
      `    --role-name "$ROLE_NAME"${createRolePathFlag} \\`,
      `    --assume-role-policy-document "$TEMP_TRUST_POLICY" \\`,
      `    --description ${shSingleQuote(`Keyless OIDC read-only role for Flamingo (${connectionName})`)}`,
      `  aws iam attach-role-policy \\`,
      `    --role-name "$ROLE_NAME" \\`,
      `    --policy-arn "arn:\${PARTITION}:iam::aws:policy/ReadOnlyAccess"`,
      `fi`,
      ``,
      `ROLE_ARN=$(aws iam get-role --role-name "$ROLE_NAME" --query Role.Arn --output text)`,
      `printf '\\nPaste this IAM Role ARN into Flamingo:\\n%s\\n' "$ROLE_ARN"`,
    ].join("\n");

    return [
      `# Flamingo AWS Keyless OIDC Setup (Step 1 of 2 — Bootstrap Role)`,
      ``,
      `Run these AWS CLI commands to register Flamingo's OIDC Identity Provider and create the IAM role \`${roleName}\` for connection \`${connectionName}\` (region \`${region}\`, services: \`${services.join(", ")}\`).`,
      ``,
      `> Note: This attaches AWS managed \`ReadOnlyAccess\` so you can get started quickly. Operators can narrow permissions to only \`${services.join(", ")}\`.`,
      ``,
      "```bash",
      script,
      "```",
      ``,
      `## Next steps`,
      `1. Paste the printed **IAM Role ARN** into Flamingo and click **Create connection**.`,
      `2. Right after saving, open the \`${connectionName}\` connection card in Flamingo, click **Copy agent instructions** to run the finalized subject-pinning command (\`aws iam update-assume-role-policy\`), and click **Test**.`,
    ].join("\n");
  }

  const script = [
    ...baseLines,
    ``,
    `# 3. Create or update the IAM role with Flamingo's exact pinned trust policy`,
    `TRUST_POLICY=$(cat <<EOF`,
    `{`,
    `  "Version": "2012-10-17",`,
    `  "Statement": [`,
    `    {`,
    `      "Effect": "Allow",`,
    `      "Principal": { "Federated": "\${OIDC_ARN}" },`,
    `      "Action": "sts:AssumeRoleWithWebIdentity",`,
    `      "Condition": {`,
    `        "StringEquals": {`,
    `          "\${ISSUER_PROVIDER}:aud": "\${AUDIENCE}",`,
    `          "\${ISSUER_PROVIDER}:sub": "\${SUBJECT}"`,
    `        }`,
    `      }`,
    `    }`,
    `  ]`,
    `}`,
    `EOF`,
    `)`,
    ``,
    `if aws iam get-role --role-name "$ROLE_NAME" >/dev/null 2>&1; then`,
    `  aws iam update-assume-role-policy \\`,
    `    --role-name "$ROLE_NAME" \\`,
    `    --policy-document "$TRUST_POLICY"`,
    `else`,
    `  aws iam create-role \\`,
    `    --role-name "$ROLE_NAME"${createRolePathFlag} \\`,
    `    --assume-role-policy-document "$TRUST_POLICY" \\`,
    `    --description ${shSingleQuote(`Keyless OIDC role for Flamingo (${connectionName})`)}`,
    `  aws iam attach-role-policy \\`,
    `    --role-name "$ROLE_NAME" \\`,
    `    --policy-arn "arn:\${PARTITION}:iam::aws:policy/ReadOnlyAccess"`,
    `fi`,
    ``,
    `aws iam get-role --role-name "$ROLE_NAME" --query Role.Arn --output text`,
  ].join("\n");

  const accountHint = parsedRole
    ? ` (expected AWS account \`${parsedRole.accountId}\`, role \`${trimmedRoleArn}\`)`
    : trimmedRoleArn
      ? ` (role \`${trimmedRoleArn}\`)`
      : "";

  return [
    `# Flamingo AWS Keyless OIDC Setup — Pin Trust Policy (\`${connectionName}\`)`,
    ``,
    `Run this idempotent AWS CLI script${accountHint} to ensure Flamingo's OIDC provider exists and pin \`${roleName}\` to this connection's finalized immutable subject \`${subject}\` (region \`${region}\`, services: \`${services.join(", ")}\`).`,
    ``,
    `> Note: If the role does not exist yet, it is created with AWS managed \`ReadOnlyAccess\` (operators can narrow permissions to only \`${services.join(", ")}\`). If it already exists, only its trust policy is updated.`,
    ``,
    "```bash",
    script,
    "```",
    ``,
    `## Verify`,
    `Return to Flamingo (**Settings → Connections**) and click **Test** on \`${connectionName}\` to confirm STS \`AssumeRoleWithWebIdentity\` succeeds.`,
  ].join("\n");
}

const DEFAULT_CLOUDFLARE_PERMISSION_GROUPS: readonly string[] = [
  "Workers Scripts Read",
  "Account Analytics Read",
  "Zone Read",
  "DNS Read",
  "D1 Read",
  "Workers R2 Storage Read",
  "Workers KV Storage Read",
  "Pages Read",
];

const DEFAULT_CLOUDFLARE_OAUTH_SCOPES: readonly string[] = [
  "account:read",
  "zone:read",
  "workers_scripts:read",
  "workers_observability:read",
  "d1:read",
  "r2:read",
  "workers_kv:read",
  "pages:read",
  "analytics:read",
];

export interface CloudflareCliAgentInstructionsInput {
  connectionName?: string;
  mode: "service" | "oauth";
  origin: string;
  scopes?: readonly string[];
  accountHint?: string;
  isRotation?: boolean;
}

export function buildCloudflareCliAgentInstructions(
  input: CloudflareCliAgentInstructionsInput,
): string {
  const connectionName = input.connectionName?.trim() || "cloudflare";
  const normalizedOrigin = input.origin.trim().replace(/\/+$/, "");
  const redirectUri = normalizedOrigin
    ? `${normalizedOrigin}/oauth/apis/callback`
    : "<FLAMINGO_ORIGIN>/oauth/apis/callback";
  const scopes = (input.scopes ?? []).map((s) => s.trim()).filter(Boolean);
  const accountHint = input.accountHint?.trim() || "";
  const isRotation = Boolean(input.isRotation);

  if (input.mode === "oauth") {
    const scopeList = scopes.length > 0 ? scopes : DEFAULT_CLOUDFLARE_OAUTH_SCOPES;
    const scopeHeading = scopes.length > 0
      ? `Requested scopes for this connection`
      : `Common read-only Cloudflare OAuth scopes (select only what your databases need)`;

    const lines = [
      isRotation
        ? `# Flamingo Cloudflare OAuth 2.0 Credential Rotation (\`${connectionName}\`)`
        : `# Flamingo Cloudflare OAuth 2.0 Setup (\`${connectionName}\`)`,
      ``,
      `Configure a Cloudflare OAuth 2.0 application (including Private org-only Cloudflare OAuth clients) for Flamingo connection \`${connectionName}\`.`,
      ...(accountHint ? [``, `- **Target Cloudflare account:** \`${accountHint}\``] : []),
      ``,
      `## OAuth Application Settings`,
      `- **Cloudflare OAuth Apps:** https://dash.cloudflare.com/?to=/:account/manage-account/oauth-apps`,
      `- **Redirect URI:** \`${redirectUri}\``,
      `- **PKCE:** \`S256\` (enforced automatically by Flamingo)`,
      `- **Automatic identity scopes:** \`user:read\`, \`offline_access\``,
      `- **${scopeHeading}:** ${scopeList.map((scope) => `\`${scope}\``).join(", ")}`,
      ``,
      `## Steps`,
      ...(isRotation
        ? [
            `1. Open your Cloudflare OAuth application and rotate or generate a fresh **Client Secret** (confirm the Redirect URI matches \`${redirectUri}\`).`,
            `2. Never commit or log the Client Secret to files. Paste the new secret into Flamingo (**Settings → Connections → ${connectionName} → Replace secret**).`,
            `3. Save the change and click **Test** (or reconnect from a granted site) to verify OAuth token exchange.`,
          ]
        : [
            `1. Open **Cloudflare OAuth Apps** above and create an OAuth 2.0 application (select **Private** for an org-only internal client).`,
            `2. Add \`${redirectUri}\` to the application's allowed redirect URIs and enable the scopes needed by your databases.`,
            `3. Copy the **Client ID** and **Client Secret** into Flamingo's **Set up Cloudflare** dialog (never commit or log the Client Secret in files).`,
            `4. Click **Create connection**, then connect an account from a granted site and click **Test**.`,
          ]),
      ``,
      `> Tip: For headless agent provisioning with Cloudflare's \`cf\` CLI instead of per-user OAuth, switch Authentication method to **API Key / Token** and mint a scoped Account API Token with \`cf accounts tokens create\`.`,
    ];

    return lines.join("\n");
  }

  const tokenName = `flamingo-${connectionName}`;
  const accountExportLine = accountHint
    ? `export CLOUDFLARE_ACCOUNT_ID=${shSingleQuote(accountHint)}`
    : `export CLOUDFLARE_ACCOUNT_ID="<ACCOUNT_ID>"`;

  const script = [
    `set -euo pipefail`,
    ``,
    `TOKEN_NAME=${shSingleQuote(tokenName)}`,
    ``,
    `# 1. Ensure Cloudflare \`cf\` CLI is installed (Node.js 22.18+) and signed in`,
    `command -v cf >/dev/null 2>&1 || npm install -g cf`,
    `cf auth whoami || cf auth login`,
    ``,
    `# 2. List accounts and select the target account ID`,
    `cf accounts list`,
    accountExportLine,
    ``,
    `# 3. Discover exact least-privilege read permission group IDs (note each group's \`scopes\`)`,
    `cf accounts tokens permission-groups list`,
    ``,
    `# 4. Inspect the schema, preview with --dry-run, then create the scoped Account API Token`,
    `cf schema accounts tokens create`,
    ``,
    `# Fill in permission group IDs from step 3.`,
    `# Account-scoped groups use "com.cloudflare.api.account.\${CLOUDFLARE_ACCOUNT_ID}": "*".`,
    `# If you also select zone-scoped groups (e.g. Zone Read, DNS Read), add a second policy`,
    `# entry with "resources": { "com.cloudflare.api.account.zone.*": "*" }.`,
    `POLICIES_JSON=$(cat <<EOF`,
    `[`,
    `  {`,
    `    "effect": "allow",`,
    `    "permission_groups": [`,
    `      { "id": "<ACCOUNT_PERMISSION_GROUP_ID>" }`,
    `    ],`,
    `    "resources": {`,
    `      "com.cloudflare.api.account.\${CLOUDFLARE_ACCOUNT_ID}": "*"`,
    `    }`,
    `  }`,
    `]`,
    `EOF`,
    `)`,
    ``,
    `cf accounts tokens create \\`,
    `  --name "$TOKEN_NAME" \\`,
    `  --policies "$POLICIES_JSON" \\`,
    `  --dry-run`,
    ``,
    `TOKEN=$(cf accounts tokens create \\`,
    `  --name "$TOKEN_NAME" \\`,
    `  --policies "$POLICIES_JSON" \\`,
    `  | jq -r '.value // .result.value')`,
    ``,
    `# 5. Verify the minted token against Flamingo's probe endpoint (never commit or log $TOKEN)`,
    `curl -fsS -H "Authorization: Bearer $TOKEN" \\`,
    `  "https://api.cloudflare.com/client/v4/accounts?per_page=1" >/dev/null \\`,
    `  && echo "Cloudflare Account API Token verified."`,
  ].join("\n");

  const accountSummary = accountHint ? ` for account \`${accountHint}\`` : "";
  const requestedScopeNote = scopes.length > 0
    ? `> Requested scopes for this connection: ${scopes.map((s) => `\`${s}\``).join(", ")}. Match only the corresponding permission groups.`
    : `> Suggested least-privilege read permission groups for Flamingo dashboards: ${DEFAULT_CLOUDFLARE_PERMISSION_GROUPS.map((g) => `\`${g}\``).join(", ")} (or a narrower subset matching only what your databases need).`;

  return [
    isRotation
      ? `# Flamingo Cloudflare API Token Rotation via \`cf\` CLI (\`${connectionName}\`)`
      : `# Flamingo Cloudflare API Token Setup via \`cf\` CLI (\`${connectionName}\`)`,
    ``,
    `Run these commands with Cloudflare's official \`cf\` CLI to mint a least-privilege Account API Token (\`cfat_...\`) named \`${tokenName}\`${accountSummary}.`,
    ``,
    requestedScopeNote,
    ``,
    "```bash",
    script,
    "```",
    ``,
    `## Next steps`,
    ...(isRotation
      ? [
          `1. Hand the minted token directly to the operator or paste the raw token into Flamingo (**Settings → Connections → ${connectionName} → Replace secret**). Never commit, save to disk, or log the token in files, and run \`unset TOKEN\` when done.`,
          `2. Click **Replace secret**, then click **Test** on \`${connectionName}\` to confirm \`/client/v4/accounts?per_page=1\` succeeds.`,
          `3. Revoke the previous Cloudflare API token once verified.`,
        ]
      : [
          `1. Hand the minted token directly to the operator or paste the raw token into Flamingo's **Set up Cloudflare** dialog (Flamingo adds the \`Bearer \` prefix automatically). Never commit, save to disk, or log the token in files, and run \`unset TOKEN\` when done.`,
          `2. Click **Create connection**, then click **Test** on \`${connectionName}\` to verify access.`,
        ]),
  ].join("\n");
}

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

export const oauth = (kind: Registration["kind"]) => kind === "oauth2";

export function isInteractiveOAuth(registration: Registration): boolean {
  return registration.kind === "oauth2" && registration.grantType !== "client_credentials";
}

export function registrationKindLabel(registration: Registration): string {
  if (registration.kind === "oauth2" && registration.grantType === "client_credentials") {
    return "OAuth 2.0 (Client Credentials)";
  }
  return kinds[registration.kind];
}

const CALENDAR_MCP_HOST = "calendarmcp.googleapis.com";
const CALENDAR_MCP_GUIDE_URL =
  "https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server";

export function registrationHosts(registration: Pick<Registration, "host" | "hosts">): string[] {
  return registration.hosts?.length ? [...registration.hosts] : [registration.host];
}

export function providerForRegistration(registration: Registration): Provider | undefined {
  if (registration.kind === "aws_oidc") {
    return findProviderById("aws");
  }
  if (registration.preset && registration.preset !== "custom") {
    return findProviderById(registration.preset);
  }
  if (registration.kind === "oauth2") return undefined;
  return matchProviderByHosts(registrationHosts(registration));
}

function humanizeBundleId(id: string): string {
  return id
    .split("-")
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

function bundleMatchesRequest(
  bundle: ProviderBundle,
  provider: Provider,
  request: AccessRequest,
): boolean {
  const host = bundle.host ?? provider.hosts[0];
  if (bundle.awsService) {
    const hasServiceHost = request.api.hosts.some((h) => {
      const lower = h.toLowerCase();
      if (bundle.awsService === "s3") {
        return lower === "s3.amazonaws.com" || /(?:^|\.)s3\.(?:dualstack\.)?[a-z]{2}-/.test(lower);
      }
      return lower.startsWith(`${bundle.awsService}.`);
    });
    if (!hasServiceHost) return false;
  } else if (!host || !request.api.hosts.includes(host)) {
    return false;
  }
  if (!bundle.paths.every((path) => request.api.paths.includes(path))) return false;
  if (!bundle.methods.every((method) => request.api.methods.includes(method))) return false;
  const bundleTools = bundle.tools ?? [];
  if (bundleTools.length > 0) {
    if (!bundleTools.every((tool) => request.tools.includes(tool))) return false;
  } else if (request.tools.length > 0) {
    return false;
  }
  if (bundle.allowedOperations && request.api.auth.type === "connection") {
    const reqOps = request.api.auth.allowedOperations ?? [];
    const expected = bundle.allowedOperations;
    const matchedOp = reqOps.some(
      (rule) =>
        rule.header === expected.header &&
        rule.bodyFormParam === expected.bodyFormParam &&
        expected.values.every((val) => rule.values.includes(val)),
    );
    if (!matchedOp) return false;
  }
  if (request.scopes.length > 0 && bundle.scopes.length > 0) {
    if (!bundle.scopes.every((scope) => request.scopes.includes(scope))) return false;
  }
  return true;
}

export function matchRequestBundles(
  request: AccessRequest,
  provider?: Provider,
): Array<{ id: string; label: string }> {
  const matched = provider ?? matchProviderByHosts(request.api.hosts);
  if (!matched || matched.bundles.length === 0) return [];
  const presentation = getProviderPresentation(matched.id);
  return matched.bundles
    .filter((bundle) => bundleMatchesRequest(bundle, matched, request))
    .map((bundle) => ({
      id: bundle.id,
      label: presentation.bundleLabels?.[bundle.id] ?? humanizeBundleId(bundle.id),
    }));
}

export function requestSummary(request: AccessRequest): string {
  const provider = matchProviderByHosts(request.api.hosts);
  const bundles = matchRequestBundles(request, provider);
  if (bundles.length > 0) {
    return bundles.map((b) => b.label).join(" · ");
  }
  return `${request.api.methods.join(", ")} · ${request.api.hosts.join(", ")}`;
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

export interface ConnectionSetupProps {
  request?: AccessRequest;
  draft?: ConnectionChange;
  origin: string;
  orgId?: string;
  workloadIssuer?: string;
  /** Controlled provider selection for the 2-step new-connection flow. */
  selectedProvider?: Provider | null;
  onSelectProvider?: (provider: Provider | null) => void;
  existingNames?: ReadonlySet<string>;
  onDiscoverIssuer?: (issuer: string) => Promise<DiscoveredOAuthMetadata>;
}

function defaultKindForProvider(provider: Provider | undefined, requireOAuth: boolean): Registration["kind"] {
  if (requireOAuth) return "oauth2";
  if (provider?.awsOidc) return "aws_oidc";
  if (provider?.id === "custom" || !provider) return "bearer";
  if (provider.oauth) return "oauth2";
  return "header";
}

function suggestConnectionName(provider: Provider, existingNames?: ReadonlySet<string>): string {
  if (provider.id === "custom") return "";
  if (!existingNames || !existingNames.has(provider.id)) return provider.id;
  for (let i = 2; i < 100; i++) {
    const candidate = `${provider.id}-${i}`;
    if (!existingNames.has(candidate)) return candidate;
  }
  return `${provider.id}-connection`;
}

const TOKEN_AUTH_OPTIONS: ReadonlyArray<{ value: OAuthTokenAuthMethod; label: string }> = [
  { value: "client_secret_post", label: "Client secret in body (client_secret_post)" },
  { value: "client_secret_basic", label: "HTTP Basic header (client_secret_basic)" },
];

const TOKEN_BODY_OPTIONS: ReadonlyArray<{ value: "form" | "json"; label: string }> = [
  { value: "form", label: "Form-encoded (application/x-www-form-urlencoded)" },
  { value: "json", label: "JSON (application/json)" },
];

export function ConnectionSetup({
  request,
  draft,
  origin,
  orgId,
  workloadIssuer,
  selectedProvider: controlledProvider,
  onSelectProvider,
  existingNames,
  onDiscoverIssuer,
}: ConnectionSetupProps) {
  const [internalProvider, setInternalProvider] = useState<Provider | null>(null);
  const isControlled = controlledProvider !== undefined;
  const pickedProvider = isControlled ? controlledProvider : internalProvider;

  const setPickedProvider = (next: Provider | null) => {
    if (!isControlled) setInternalProvider(next);
    onSelectProvider?.(next);
  };

  const registration = draft?.registration;
  const oauthApp = registration?.kind === "oauth2" ? registration : undefined;
  const awsDraft = registration?.kind === "aws_oidc" ? registration : undefined;
  const fixedHosts = registration
    ? registrationHosts(registration)
    : request
      ? [...request.api.hosts]
      : undefined;

  const matchedProvider = registration
    ? providerForRegistration(registration)
    : request
      ? matchProviderByHosts(request.api.hosts)
      : pickedProvider ?? undefined;

  const isGuidedNewFlow = !request && !draft;

  const requiresOAuth = Boolean(
    registration
      ? registration.kind === "oauth2"
      : request
        ? request.scopes.length > 0 || (matchedProvider && !matchedProvider.service && !matchedProvider.awsOidc && !!matchedProvider.oauth)
        : matchedProvider && matchedProvider.id !== "custom" && !matchedProvider.service && !matchedProvider.awsOidc && !!matchedProvider.oauth,
  );

  const [kind, setKind] = useState<Registration["kind"]>(() =>
    registration?.kind ?? defaultKindForProvider(matchedProvider, requiresOAuth),
  );
  const [connectionName, setConnectionName] = useState(
    () =>
      draft?.name ??
      request?.name ??
      (matchedProvider ? suggestConnectionName(matchedProvider, existingNames) : ""),
  );
  const [awsRoleArn, setAwsRoleArn] = useState(() => awsDraft?.roleArn ?? "");
  const [awsRegion, setAwsRegion] = useState(
    () => awsDraft?.region ?? inferAwsRegionFromHosts(request?.api.hosts),
  );
  const [awsServices, setAwsServices] = useState<AwsOidcServiceId[]>(
    () => (awsDraft ? [...awsDraft.services] : inferAwsServicesFromHosts(request?.api.hosts)),
  );
  const [awsAudience, setAwsAudience] = useState(
    () => awsDraft?.audience ?? AWS_OIDC_DEFAULT_AUDIENCE,
  );
  const [awsDurationSeconds, setAwsDurationSeconds] = useState(
    () => String(awsDraft?.durationSeconds ?? AWS_OIDC_DEFAULT_DURATION_SECONDS),
  );
  const [customPrefix, setCustomPrefix] = useState("");
  const [grantType, setGrantType] = useState<OAuthGrantType>(() => oauthApp?.grantType ?? "authorization_code");
  const [issuerInput, setIssuerInput] = useState(() => oauthApp?.issuer ?? "");
  const [authorizeUrl, setAuthorizeUrl] = useState(() => oauthApp?.authorizeUrl ?? "");
  const [tokenUrl, setTokenUrl] = useState(() => oauthApp?.tokenUrl ?? "");
  const [userInfoUrl, setUserInfoUrl] = useState(() => oauthApp?.userInfoUrl ?? "");
  const [refreshUrl, setRefreshUrl] = useState(() => oauthApp?.refreshUrl ?? "");
  const [pkceEnabled, setPkceEnabled] = useState(() => oauthApp?.pkce ?? true);
  const [tokenAuthMethod, setTokenAuthMethod] = useState<OAuthTokenAuthMethod>(
    () => oauthApp?.tokenAuthMethod ?? "client_secret_post",
  );
  const [tokenBodyFormat, setTokenBodyFormat] = useState<"form" | "json">(
    () => oauthApp?.tokenBodyFormat ?? "form",
  );
  const [discovering, setDiscovering] = useState(false);
  const [discoverSummary, setDiscoverSummary] = useState("");
  const [discoverError, setDiscoverError] = useState("");

  // Sync auth mode when switching selected provider in the 2-step flow.
  useEffect(() => {
    setConnectionName(
      draft?.name ??
        request?.name ??
        (matchedProvider ? suggestConnectionName(matchedProvider, existingNames) : ""),
    );
    if (registration) {
      setKind(registration.kind);
      if (registration.kind === "oauth2") {
        setGrantType(registration.grantType ?? "authorization_code");
        setIssuerInput(registration.issuer ?? "");
        setAuthorizeUrl(registration.authorizeUrl ?? "");
        setTokenUrl(registration.tokenUrl ?? "");
        setUserInfoUrl(registration.userInfoUrl ?? "");
        setRefreshUrl(registration.refreshUrl ?? "");
        setPkceEnabled(registration.pkce ?? true);
        setTokenAuthMethod(registration.tokenAuthMethod ?? "client_secret_post");
        setTokenBodyFormat(registration.tokenBodyFormat ?? "form");
      } else if (registration.kind === "aws_oidc") {
        setAwsRoleArn(registration.roleArn);
        setAwsRegion(registration.region);
        setAwsServices([...registration.services]);
        setAwsAudience(registration.audience);
        setAwsDurationSeconds(String(registration.durationSeconds));
      }
      return;
    }
    if (matchedProvider) {
      setKind(defaultKindForProvider(matchedProvider, requiresOAuth));
    }
    setAwsRoleArn("");
    setAwsRegion(inferAwsRegionFromHosts(request?.api.hosts));
    setAwsServices(inferAwsServicesFromHosts(request?.api.hosts));
    setAwsAudience(AWS_OIDC_DEFAULT_AUDIENCE);
    setAwsDurationSeconds(String(AWS_OIDC_DEFAULT_DURATION_SECONDS));
    setCustomPrefix("");
    setGrantType("authorization_code");
    setIssuerInput("");
    setAuthorizeUrl("");
    setTokenUrl("");
    setUserInfoUrl("");
    setRefreshUrl("");
    setPkceEnabled(true);
    setTokenAuthMethod("client_secret_post");
    setTokenBodyFormat("form");
    setDiscoverSummary("");
    setDiscoverError("");
  }, [draft?.name, matchedProvider?.id, registration, request?.api.hosts, request?.name, requiresOAuth]);

  const effectiveWorkloadIssuer = (workloadIssuer || origin).replace(/\/+$/, "");
  const awsPartition = partitionForAwsRegion(awsRegion);
  const awsPreviewSubject = `org:${orgId || "<ORG_ID>"}:connection:<assigned-on-create>`;
  const awsPreviewTrustPolicyJson = useMemo(() => {
    if (kind !== "aws_oidc" || !effectiveWorkloadIssuer.startsWith("https://")) return "";
    const parsedRole = parseAwsIamRoleArn(awsRoleArn.trim());
    try {
      const policy = buildAwsOidcTrustPolicy({
        issuer: effectiveWorkloadIssuer,
        subject: awsPreviewSubject,
        audience: awsAudience.trim() || AWS_OIDC_DEFAULT_AUDIENCE,
        ...(parsedRole ? { accountId: parsedRole.accountId, partition: parsedRole.partition } : { partition: awsPartition }),
      });
      return JSON.stringify(policy, null, 2);
    } catch {
      return "";
    }
  }, [awsAudience, awsPartition, awsPreviewSubject, awsRoleArn, effectiveWorkloadIssuer, kind]);

  // Step 1: Provider Picker when starting a brand-new connection.
  if (isGuidedNewFlow && !pickedProvider) {
    return <ProviderPicker onSelect={(provider) => setPickedProvider(provider)} />;
  }

  const isCustomProvider = !matchedProvider || matchedProvider.id === "custom";
  const isAwsOidcKind = kind === "aws_oidc";
  const preset = registration
    ? registration.preset ?? ""
    : matchedProvider && matchedProvider.id !== "custom"
      ? matchedProvider.id
      : "";

  const derivedAwsHosts = isAwsOidcKind ? awsOidcDerivedHosts(awsRegion, awsServices) : [];
  const effectiveHosts = isAwsOidcKind
    ? fixedHosts ?? derivedAwsHosts
    : fixedHosts ?? (matchedProvider && !isCustomProvider ? [...matchedProvider.hosts] : []);
  const callbackUrl = `${origin}/oauth/apis/callback`;
  const presentation = getProviderPresentation(matchedProvider?.id);

  const isOAuth = oauth(kind);
  const customOAuth = isOAuth && (!preset || preset === "custom");
  const isClientCreds = customOAuth && grantType === "client_credentials";
  const isInteractive = isOAuth && !isClientCreds;

  // Determine whether the user can switch auth modes.
  const canSwitchCatalogMode = Boolean(
    !registration &&
      matchedProvider &&
      !isCustomProvider &&
      matchedProvider.oauth &&
      matchedProvider.service &&
      !requiresOAuth,
  );
  const canSwitchCustomMode = Boolean(!registration && isCustomProvider && !requiresOAuth);
  const allowCustomOAuthForRequest = !request || request.api.hosts.length === 1;

  // Determine effective valuePrefix (preserving draft registration valuePrefix verbatim!).
  const draftValuePrefix =
    registration && (registration.kind === "header" || registration.kind === "query")
      ? registration.valuePrefix
      : undefined;
  const inheritedDraftPrefix =
    registration &&
    registration.kind === "header" &&
    registration.valuePrefix === undefined &&
    registration.preset
      ? matchedProvider?.service?.valuePrefix
      : undefined;
  const catalogValuePrefix =
    !registration && !isCustomProvider && kind === "header"
      ? matchedProvider.service?.valuePrefix
      : undefined;
  const effectiveValuePrefix =
    kind === "bearer"
      ? "Bearer "
      : draftValuePrefix ?? inheritedDraftPrefix ?? catalogValuePrefix ?? (customPrefix || undefined);

  const draftDefaultHeaders = registration?.defaultHeaders;
  const automaticHeaders =
    draftDefaultHeaders && Object.keys(draftDefaultHeaders).length > 0
      ? draftDefaultHeaders
      : !isCustomProvider
        ? matchedProvider.defaultHeaders
        : undefined;

  const setupUrl = !isCustomProvider
    ? isAwsOidcKind
      ? matchedProvider.setup.awsOidc
      : isOAuth
        ? matchedProvider.setup.oauth
        : matchedProvider.setup.service
    : undefined;

  const setupCtaLabel = !isCustomProvider
    ? isAwsOidcKind
      ? presentation.awsOidcCtaLabel ?? "Open AWS IAM Roles"
      : isOAuth
        ? presentation.oauthCtaLabel ?? `Open ${matchedProvider.name} OAuth setup`
        : presentation.serviceCtaLabel ?? `Open ${matchedProvider.name} credentials`
    : undefined;

  const setupSteps = !isCustomProvider
    ? isAwsOidcKind
      ? presentation.awsOidcSteps
      : isOAuth
        ? presentation.oauthSteps
        : presentation.serviceSteps
    : undefined;

  const includesCalendarMcp = effectiveHosts.includes(CALENDAR_MCP_HOST);
  const fieldResetKey = `${matchedProvider?.id ?? "custom"}:${kind}:${grantType}`;

  const defaultFieldValue = registration
    ? registration.kind === "oauth2"
      ? registration.clientId
      : registration.kind === "header" || registration.kind === "query"
        ? registration.field
        : ""
    : !isOAuth && !isCustomProvider && matchedProvider.service
      ? matchedProvider.service.field
      : kind === "header"
        ? "Authorization"
        : "";

  const secretLabel = isOAuth
    ? "Client secret"
    : kind === "bearer"
      ? "Bearer token"
      : !isCustomProvider && matchedProvider.service
        ? matchedProvider.service.label
        : kind === "header"
          ? effectiveValuePrefix
            ? "Token / API key"
            : "Header value"
          : "API key";

  async function handleDiscover() {
    if (!onDiscoverIssuer || discovering) return;
    const issuer = issuerInput.trim();
    if (!issuer) {
      setDiscoverError("Enter an HTTPS OIDC or OAuth 2.0 issuer URL first.");
      return;
    }
    setDiscovering(true);
    setDiscoverError("");
    setDiscoverSummary("");
    try {
      const meta = await onDiscoverIssuer(issuer);
      setIssuerInput(meta.issuer);
      if (meta.authorizeUrl) setAuthorizeUrl(meta.authorizeUrl);
      setTokenUrl(meta.tokenUrl);
      if (meta.userInfoUrl) setUserInfoUrl(meta.userInfoUrl);
      setPkceEnabled(meta.pkceSupported);
      if (meta.tokenAuthMethodsSupported?.includes("client_secret_basic") &&
          !meta.tokenAuthMethodsSupported?.includes("client_secret_post")) {
        setTokenAuthMethod("client_secret_basic");
      } else if (meta.tokenAuthMethodsSupported?.includes("client_secret_post")) {
        setTokenAuthMethod("client_secret_post");
      }
      if (!meta.authorizeUrl && meta.grantTypesSupported?.includes("client_credentials")) {
        setGrantType("client_credentials");
      }
      const parts = [
        "Endpoints discovered",
        meta.pkceSupported ? "PKCE S256" : "No PKCE advertised",
        meta.scopesSupported.length ? `${meta.scopesSupported.length} scopes` : "",
      ].filter(Boolean);
      setDiscoverSummary(parts.join(" · "));
    } catch (err) {
      setDiscoverError((err as Error).message);
    } finally {
      setDiscovering(false);
    }
  }

  return (
    <div className="min-w-0 space-y-4">
      {/* Step 2 Back Navigation & Selected Provider Header */}
      {isGuidedNewFlow && matchedProvider && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/25 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <ProviderIcon provider={matchedProvider} size="md" />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-foreground">
                {matchedProvider.name}
              </div>
              <p className="truncate text-xs text-muted-foreground">{presentation.tagline}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setPickedProvider(null)}
          >
            <ArrowLeft className="size-3.5" />
            <span>Back to providers</span>
          </Button>
        </div>
      )}

      {/* Hidden fields preserving validated registration & multi-host targets */}
      <input type="hidden" name="kind" value={kind} />
      {preset && <input type="hidden" name="preset" value={preset} />}
      {!isAwsOidcKind && effectiveHosts.map((host) => (
        <input key={host} type="hidden" name="hosts" value={host} />
      ))}
      {isAwsOidcKind && (
        <>
          <input type="hidden" name="region" value={awsRegion} />
          {awsServices.map((svc) => (
            <input key={svc} type="hidden" name="services" value={svc} />
          ))}
        </>
      )}
      {!isOAuth && !isAwsOidcKind && draftValuePrefix !== undefined && (
        <input type="hidden" name="valuePrefix" value={draftValuePrefix} />
      )}
      {!isOAuth && !isAwsOidcKind && draftValuePrefix === undefined && catalogValuePrefix !== undefined && (
        <input type="hidden" name="valuePrefix" value={catalogValuePrefix} />
      )}
      {!isOAuth && !isAwsOidcKind && !registration && isCustomProvider && kind === "header" && customPrefix.length > 0 && (
        <input type="hidden" name="valuePrefix" value={customPrefix} />
      )}
      {draftDefaultHeaders && Object.keys(draftDefaultHeaders).length > 0 && (
        <input
          type="hidden"
          name="defaultHeaders"
          value={JSON.stringify(draftDefaultHeaders)}
        />
      )}
      {registration && registration.kind !== "aws_oidc" && registration.probePath && (
        <input type="hidden" name="probePath" value={registration.probePath} />
      )}
      {customOAuth && (
        <>
          <input type="hidden" name="grantType" value={grantType} />
          <input type="hidden" name="tokenAuthMethod" value={tokenAuthMethod} />
          <input type="hidden" name="tokenBodyFormat" value={tokenBodyFormat} />
          {!isClientCreds && <input type="hidden" name="pkce" value={pkceEnabled ? "true" : "false"} />}
        </>
      )}

      {/* Request or Draft Destination Summary */}
      {(request || draft) ? (
        <div className="space-y-3 rounded-xl border border-border/85 bg-muted/25 p-3.5">
          <input type="hidden" name="name" value={draft?.name ?? request?.name ?? ""} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <ProviderIcon provider={matchedProvider} size="md" />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-sm font-semibold text-foreground">
                    {draft?.name ?? request?.name}
                  </span>
                  {matchedProvider && (
                    <Badge variant="secondary" className="text-[11px]">
                      {matchedProvider.name}
                    </Badge>
                  )}
                  <Badge variant="outline" className="text-[11px]">
                    {registration ? registrationKindLabel(registration) : kinds[kind]}
                  </Badge>
                </div>
                {request && (
                  <p className="mt-0.5 text-xs text-muted-foreground">{requestSummary(request)}</p>
                )}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <p className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
              Destination {effectiveHosts.length === 1 ? "host" : `hosts (${effectiveHosts.length})`}
            </p>
            <HostChips hosts={effectiveHosts} />
          </div>

          {draft && registration && (
            <div className="space-y-2 border-t border-border/70 pt-2.5 text-xs text-muted-foreground">
              <p className="text-foreground/90">
                Confirm these validated setup link settings before entering your secret.
              </p>
              {(registration.kind === "header" || registration.kind === "query") && (
                <div className="flex flex-wrap items-center gap-2">
                  <span>
                    {registration.kind === "header" ? "Header" : "Query param"}:{" "}
                    <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-foreground">
                      {registration.field}
                    </code>
                  </span>
                  {draftValuePrefix && (
                    <span>
                      Prefix:{" "}
                      <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-foreground">
                        {draftValuePrefix}
                      </code>
                    </span>
                  )}
                </div>
              )}
              {registration.kind === "headers" && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>Headers:</span>
                  {registration.fields.map((f) => (
                    <code
                      key={f}
                      className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-foreground"
                    >
                      {f}
                    </code>
                  ))}
                </div>
              )}
              {registration.kind !== "aws_oidc" && registration.probePath && (
                <div>
                  Test probe:{" "}
                  <code className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-foreground">
                    GET {registration.probePath}
                  </code>
                </div>
              )}
              {draftDefaultHeaders && Object.keys(draftDefaultHeaders).length > 0 && (
                <div className="space-y-1">
                  <p className="font-medium text-foreground/80">Default headers:</p>
                  <div className="flex flex-wrap gap-1.5">
                    {Object.entries(draftDefaultHeaders).map(([k, v]) => (
                      <code
                        key={k}
                        className="rounded border border-border/70 bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                      >
                        {k}: {v}
                      </code>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="min-w-0 space-y-3">
          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium">
            <span>Connection name</span>
            <Input
              key={matchedProvider?.id ?? "custom"}
              name="name"
              required
              pattern="[a-zA-Z0-9_\-]{1,64}"
              value={connectionName}
              onChange={(e) => setConnectionName(e.target.value)}
              placeholder={
                matchedProvider && !isCustomProvider
                  ? matchedProvider.id
                  : "e.g. billing-api"
              }
            />
            <span className="text-xs font-normal text-muted-foreground">
              Letters, numbers, dashes, and underscores. Databases reference this name in API requests.
            </span>
          </label>

          {/* Show fixed hosts for catalog providers */}
          {!isCustomProvider && !isAwsOidcKind && effectiveHosts.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                {effectiveHosts.length === 1
                  ? "API hostname"
                  : `Included API hostnames (${effectiveHosts.length})`}
              </p>
              <HostChips hosts={effectiveHosts} />
            </div>
          )}
        </div>
      )}

      {/* Auth Mode Selector (Base UI Tabs) */}
      {canSwitchCatalogMode && matchedProvider && (
        <div className="space-y-1.5">
          <span className="text-sm font-medium">Authentication method</span>
          <Tabs
            value={kind}
            onValueChange={(next) => {
              if (next === "oauth2" || next === "header") setKind(next);
            }}
            className="gap-0"
          >
            <TabsList className="w-full sm:w-fit">
              <TabsTrigger value="oauth2" className="flex-1 sm:flex-initial">
                <ShieldCheck className="size-3.5" />
                <span>OAuth 2.0</span>
              </TabsTrigger>
              <TabsTrigger value="header" className="flex-1 sm:flex-initial">
                <KeyRound className="size-3.5" />
                <span>API Key / Token</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <p className="text-xs text-muted-foreground">
            {isOAuth
              ? "Each signed-in viewer authorizes their own account."
              : "Shared organization key that you can approve per database."}
          </p>
        </div>
      )}

      {canSwitchCustomMode && (
        <div className="space-y-1.5">
          <span className="text-sm font-medium">Authentication method</span>
          <Tabs
            value={kind}
            onValueChange={(next) => {
              if (
                next === "bearer" ||
                next === "basic" ||
                next === "header" ||
                next === "headers" ||
                next === "query" ||
                next === "oauth2"
              ) {
                setKind(next);
              }
            }}
            className="gap-0"
          >
            <TabsList className="flex h-auto w-full flex-wrap justify-start gap-1">
              <TabsTrigger value="bearer" className="px-2.5 py-1 text-xs">
                <KeyRound className="size-3.5" />
                <span>Bearer</span>
              </TabsTrigger>
              <TabsTrigger value="basic" className="px-2.5 py-1 text-xs">
                <Lock className="size-3.5" />
                <span>Basic</span>
              </TabsTrigger>
              <TabsTrigger value="header" className="px-2.5 py-1 text-xs">
                <KeyRound className="size-3.5" />
                <span>Header</span>
              </TabsTrigger>
              <TabsTrigger value="headers" className="px-2.5 py-1 text-xs">
                <Layers className="size-3.5" />
                <span>Multi-header</span>
              </TabsTrigger>
              <TabsTrigger value="query" className="px-2.5 py-1 text-xs">
                <Link2 className="size-3.5" />
                <span>Query</span>
              </TabsTrigger>
              <TabsTrigger
                value="oauth2"
                disabled={!allowCustomOAuthForRequest}
                className="px-2.5 py-1 text-xs"
              >
                <ShieldCheck className="size-3.5" />
                <span>OAuth 2.0</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {!allowCustomOAuthForRequest && (
            <p className="text-xs text-muted-foreground">
              Custom OAuth endpoints require a single API hostname. Use Bearer, Basic, Header(s), or Query for multi-host APIs.
            </p>
          )}
        </div>
      )}

      {/* Custom API Hostname Input */}
      {isGuidedNewFlow && isCustomProvider && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>{isOAuth ? "API hostname" : "API hostname(s)"}</span>
          <Input
            key={`host:${kind}`}
            name="hosts"
            required
            placeholder={isOAuth ? "api.example.com" : "api.example.com, uploads.example.com"}
            autoComplete="off"
          />
          <span className="text-xs font-normal text-muted-foreground">
            {isOAuth
              ? "Lowercase hostname without https://. Endpoints must share this origin or your discovered OIDC issuer."
              : "Lowercase hostname(s) without https://. Separate multiple hosts with spaces or commas."}
          </span>
        </label>
      )}

      {/* Custom OAuth 2.0 / OIDC Configuration */}
      {customOAuth && (
        <div className="space-y-3 rounded-xl border border-border/80 bg-muted/20 p-3.5">
          {!registration && (
            <div className="space-y-1.5">
              <span className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                OAuth 2.0 Grant Type
              </span>
              <Tabs
                value={grantType}
                onValueChange={(next) => {
                  if (next === "authorization_code" || next === "client_credentials") {
                    setGrantType(next);
                  }
                }}
                className="gap-0"
              >
                <TabsList className="w-full sm:w-fit">
                  <TabsTrigger value="authorization_code" className="flex-1 text-xs sm:flex-initial">
                    Authorization Code (per-user)
                  </TabsTrigger>
                  <TabsTrigger value="client_credentials" className="flex-1 text-xs sm:flex-initial">
                    Client Credentials (M2M)
                  </TabsTrigger>
                </TabsList>
              </Tabs>
              <p className="text-xs text-muted-foreground">
                {isClientCreds
                  ? "Exchanges client credentials for an org-level machine token cached and auto-refreshed by Flamingo — no per-user sign-in required."
                  : "Each signed-in viewer authorizes their own account with the provider."}
              </p>
            </div>
          )}

          {/* Server-Side OIDC / OAuth 2.0 Discovery */}
          <div className="space-y-2 rounded-lg border border-border/75 bg-background/70 p-3">
            <label className="grid gap-1.5 text-xs font-medium">
              <span>OIDC / OAuth Issuer URL (optional — auto-fills endpoints)</span>
              <div className="flex gap-2">
                <Input
                  type="url"
                  name="issuer"
                  value={issuerInput}
                  onChange={(e) => setIssuerInput(e.target.value)}
                  readOnly={!!registration}
                  placeholder="https://auth.example.com"
                  className="font-mono text-xs"
                />
                {!registration && onDiscoverIssuer && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={discovering || !issuerInput.trim()}
                    onClick={() => void handleDiscover()}
                    className="shrink-0"
                  >
                    {discovering ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="size-3.5" />
                    )}
                    <span>{discovering ? "Discovering…" : "Discover"}</span>
                  </Button>
                )}
              </div>
            </label>
            {discoverSummary && (
              <p className="text-xs text-emerald-700 dark:text-emerald-300">{discoverSummary}</p>
            )}
            {discoverError && (
              <p role="alert" className="text-xs text-destructive">{discoverError}</p>
            )}
          </div>

          {!isClientCreds && (
            <label className="grid gap-1.5 text-sm font-medium">
              <span>Authorization URL</span>
              <Input
                type="url"
                name="authorizeUrl"
                required
                value={authorizeUrl}
                onChange={(e) => setAuthorizeUrl(e.target.value)}
                readOnly={!!registration}
                placeholder="https://api.example.com/oauth/authorize"
              />
            </label>
          )}

          <label className="grid gap-1.5 text-sm font-medium">
            <span>Token URL</span>
            <Input
              type="url"
              name="tokenUrl"
              required
              value={tokenUrl}
              onChange={(e) => setTokenUrl(e.target.value)}
              readOnly={!!registration}
              placeholder="https://api.example.com/oauth/token"
            />
          </label>

          {!isClientCreds && (
            <label className="grid gap-1.5 text-sm font-medium">
              <span>User info URL (optional)</span>
              <Input
                type="url"
                name="userInfoUrl"
                value={userInfoUrl}
                onChange={(e) => setUserInfoUrl(e.target.value)}
                readOnly={!!registration}
                placeholder="https://api.example.com/oauth/userinfo"
              />
            </label>
          )}

          <details className="space-y-3 text-sm">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
              Advanced OAuth 2.0 options (optional)
            </summary>
            <div className="space-y-3 pt-1">
              <div className="grid gap-2.5 sm:grid-cols-2">
                <div className="grid gap-1.5 text-xs font-medium">
                  <span>Token authentication</span>
                  <SelectField
                    size="sm"
                    value={tokenAuthMethod}
                    onValueChange={setTokenAuthMethod}
                    options={TOKEN_AUTH_OPTIONS}
                    disabled={!!registration}
                    aria-label="Token authentication method"
                  />
                </div>
                <div className="grid gap-1.5 text-xs font-medium">
                  <span>Token request format</span>
                  <SelectField
                    size="sm"
                    value={tokenBodyFormat}
                    onValueChange={setTokenBodyFormat}
                    options={TOKEN_BODY_OPTIONS}
                    disabled={!!registration}
                    aria-label="Token request body format"
                  />
                </div>
              </div>

              {!isClientCreds && (
                <div className="flex items-center justify-between gap-3 rounded-lg border border-border/75 bg-background/60 px-3 py-2">
                  <div>
                    <div className="text-xs font-medium text-foreground">PKCE (S256)</div>
                    <p className="text-[11px] text-muted-foreground">
                      Recommended by OAuth 2.1 for Authorization Code exchanges.
                    </p>
                  </div>
                  <Switch
                    checked={pkceEnabled}
                    onCheckedChange={(checked) => setPkceEnabled(Boolean(checked))}
                    disabled={!!registration}
                    aria-label="Enable PKCE S256"
                  />
                </div>
              )}

              <div className="grid gap-2.5 sm:grid-cols-2">
                <label className="grid gap-1.5 text-xs font-medium">
                  <span>Refresh URL (optional)</span>
                  <Input
                    type="url"
                    name="refreshUrl"
                    value={refreshUrl}
                    onChange={(e) => setRefreshUrl(e.target.value)}
                    readOnly={!!registration}
                    placeholder="Defaults to Token URL"
                  />
                </label>
                <label className="grid gap-1.5 text-xs font-medium">
                  <span>Scope separator (optional)</span>
                  <Input
                    name="scopeSeparator"
                    defaultValue={oauthApp?.scopeSeparator ?? ""}
                    readOnly={!!registration}
                    maxLength={4}
                    placeholder="Space (default)"
                  />
                </label>
              </div>

              {isClientCreds ? (
                <label className="grid gap-1.5 text-xs font-medium">
                  <span>Default scopes (optional)</span>
                  <Input
                    name="defaultScopes"
                    defaultValue={oauthApp?.defaultScopes?.join(" ") ?? ""}
                    readOnly={!!registration}
                    placeholder="e.g. read:reports write:metrics"
                  />
                </label>
              ) : (
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <label className="grid gap-1.5 text-xs font-medium">
                    <span>Account identifier field</span>
                    <Input
                      name="subjectField"
                      placeholder="sub"
                      defaultValue={oauthApp?.subjectField}
                      readOnly={!!registration}
                    />
                  </label>
                  <label className="grid gap-1.5 text-xs font-medium">
                    <span>Display label field</span>
                    <Input
                      name="labelField"
                      placeholder="email"
                      defaultValue={oauthApp?.labelField}
                      readOnly={!!registration}
                    />
                  </label>
                </div>
              )}
            </div>
          </details>
        </div>
      )}

      {/* Provider-Specific Guided Setup Steps, External Deep-Link, & Copyable Redirect URI */}
      {(isInteractive || setupSteps || setupUrl) && (
        <div className="space-y-3 rounded-xl border border-border/85 bg-muted/30 p-3.5 text-sm">
          {setupSteps && setupSteps.length > 0 && (
            <ol className="space-y-1.5 text-xs leading-relaxed text-foreground/90">
              {setupSteps.map((step, index) => (
                <li key={step} className="flex items-start gap-2">
                  <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary/15 font-mono text-[10px] font-semibold text-primary">
                    {index + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
          )}

          {(setupUrl || includesCalendarMcp) && (
            <div className="flex flex-wrap items-center gap-2">
              {setupUrl && (
                <Button
                  size="sm"
                  variant="outline"
                  nativeButton={false}
                  render={<a href={setupUrl} target="_blank" rel="noopener noreferrer" />}
                >
                  <span>{setupCtaLabel}</span>
                  <ExternalLink className="size-3.5" />
                </Button>
              )}
              {includesCalendarMcp && (
                <Button
                  size="sm"
                  variant="ghost"
                  nativeButton={false}
                  render={
                    <a href={CALENDAR_MCP_GUIDE_URL} target="_blank" rel="noopener noreferrer" />
                  }
                >
                  <span>Calendar MCP setup guide</span>
                  <ExternalLink className="size-3.5" />
                </Button>
              )}
            </div>
          )}

          {isInteractive && (
            <div className="min-w-0 space-y-1.5 rounded-lg border border-primary/25 bg-background/90 p-2.5">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                  Redirect URI
                </span>
                <CopyButton value={callbackUrl} label="Copy URI" copiedLabel="Copied URI" className="shrink-0" />
              </div>
              <code className="block break-all font-mono text-xs text-foreground">
                {callbackUrl}
              </code>
            </div>
          )}
        </div>
      )}

      {/* Cloudflare CLI / OAuth Agent Instructions Toolbar */}
      {matchedProvider?.id === "cloudflare" && (
        <CloudflareAgentInstructionsBanner
          connectionName={draft?.name ?? request?.name ?? connectionName}
          mode={isOAuth ? "oauth" : "service"}
          origin={origin}
          scopes={request?.scopes}
        />
      )}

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
            readOnly={Boolean(registration || (!isOAuth && !isCustomProvider && matchedProvider.service))}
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
            onChange={(e) => setCustomPrefix(e.target.value)}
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
      {!draft && automaticHeaders && Object.keys(automaticHeaders).length > 0 && (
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

      {/* Keyless AWS OIDC Configuration */}
      {isAwsOidcKind && (
        <div className="min-w-0 space-y-4">
          <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
            <span>
              <strong>Keyless OIDC · Zero static keys.</strong> Flamingo mints a short-lived RS256 OIDC JWT pinned to this connection&rsquo;s immutable subject, assumes your IAM role via AWS STS, caches ephemeral credentials, and signs each allowed request with SigV4.
            </span>
          </div>

          <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium">
            <span>IAM Role ARN</span>
            <Input
              name="roleArn"
              required
              value={awsRoleArn}
              onChange={(e) => setAwsRoleArn(e.target.value)}
              readOnly={!!registration}
              autoComplete="off"
              placeholder="arn:aws:iam::123456789012:role/flamingo-ops-readonly"
              className="font-mono text-xs sm:text-sm"
            />
            <span className="text-xs font-normal text-muted-foreground">
              The 12-digit AWS account ID and partition are parsed automatically to pre-fill the Trust Policy JSON below.
            </span>
          </label>

          <div className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium">
            <span>AWS Region</span>
            <SelectField
              value={awsRegion}
              onValueChange={(next) => {
                setAwsRegion(next);
                if (partitionForAwsRegion(next) === "aws-us-gov") {
                  setAwsServices((prev) => prev.filter((svc) => svc !== "ce"));
                }
              }}
              options={AWS_REGION_OPTIONS}
              disabled={!!registration}
              aria-label="AWS Region"
            />
          </div>

          <div className="min-w-0 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">Allowed AWS services</span>
              <span className="text-xs text-muted-foreground">
                {awsServices.length} selected
              </span>
            </div>
            <div className="grid min-w-0 grid-cols-1 gap-1.5 rounded-xl border border-border/80 bg-muted/20 p-2.5 sm:grid-cols-2">
              {AWS_PICKER_SERVICES.map((serviceId) => {
                const descriptor = AWS_SERVICES[serviceId];
                const unsupportedInPartition = serviceId === "ce" && awsPartition === "aws-us-gov";
                const checked = awsServices.includes(serviceId);
                return (
                  <label
                    key={serviceId}
                    className={
                      unsupportedInPartition
                        ? "flex min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground/60"
                        : "flex min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-accent/70"
                    }
                  >
                    <Checkbox
                      checked={checked}
                      disabled={Boolean(registration) || unsupportedInPartition}
                      onCheckedChange={(next) => {
                        setAwsServices((prev) =>
                          next
                            ? prev.includes(serviceId)
                              ? prev
                              : [...prev, serviceId]
                            : prev.filter((id) => id !== serviceId),
                        );
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {descriptor.name}
                    </span>
                    <Badge variant="outline" className="shrink-0 px-1.5 py-0 font-mono text-[10px]">
                      {serviceId}
                    </Badge>
                  </label>
                );
              })}
            </div>
            {awsServices.length === 0 && (
              <p role="alert" className="text-xs text-destructive">
                Select at least one AWS service to allow.
              </p>
            )}
          </div>

          {derivedAwsHosts.length > 0 && (
            <div className="min-w-0 space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">
                Derived AWS endpoints ({derivedAwsHosts.length})
              </p>
              <HostChips hosts={derivedAwsHosts} />
            </div>
          )}

          <details className="min-w-0 space-y-3 rounded-xl border border-border/75 bg-muted/20 p-3 text-sm">
            <summary className="cursor-pointer font-medium text-muted-foreground hover:text-foreground">
              Advanced STS options (optional)
            </summary>
            <div className="grid min-w-0 grid-cols-1 gap-3 pt-2 sm:grid-cols-2">
              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-xs font-medium">
                <span>STS session duration (seconds)</span>
                <Input
                  type="number"
                  name="durationSeconds"
                  min={900}
                  max={3600}
                  step={60}
                  value={awsDurationSeconds}
                  onChange={(e) => setAwsDurationSeconds(e.target.value)}
                  readOnly={!!registration}
                  className="font-mono text-xs"
                />
                <span className="font-normal text-muted-foreground">
                  900–3600s (default 900s; auto-refreshes 120s before expiry).
                </span>
              </label>
              <label className="grid min-w-0 grid-cols-1 gap-1.5 text-xs font-medium">
                <span>OIDC Audience (aud)</span>
                <Input
                  name="audience"
                  value={awsAudience}
                  onChange={(e) => setAwsAudience(e.target.value)}
                  readOnly={!!registration}
                  placeholder={AWS_OIDC_DEFAULT_AUDIENCE}
                  className="font-mono text-xs"
                />
                <span className="font-normal text-muted-foreground">
                  Default: <code>sts.amazonaws.com</code>.
                </span>
              </label>
            </div>
          </details>

          <AwsTrustPolicyPanel
            issuer={effectiveWorkloadIssuer}
            subject={awsPreviewSubject}
            audience={awsAudience.trim() || AWS_OIDC_DEFAULT_AUDIENCE}
            trustPolicyJson={awsPreviewTrustPolicyJson}
            roleArn={awsRoleArn}
            connectionName={draft?.name ?? request?.name ?? connectionName}
            region={awsRegion}
            services={awsServices}
            isPreview
          />
        </div>
      )}

      {/* Secret Inputs (Single Secret / HTTP Basic / Multi-Header) */}
      {isAwsOidcKind ? null : kind === "basic" ? (
        <BasicSecretInputs key={`basic:${fieldResetKey}`} />
      ) : kind === "headers" ? (
        <MultiHeaderSecretInputs
          key={`headers:${fieldResetKey}`}
          fixedFields={registration?.kind === "headers" ? registration.fields : undefined}
        />
      ) : (
        <SecretInput
          key={`secret:${fieldResetKey}`}
          label={secretLabel}
          placeholder={
            isOAuth
              ? "Paste OAuth Client Secret"
              : effectiveValuePrefix
                ? "Paste raw token (without prefix)"
                : "Paste secret value"
          }
          helperText={
            !isOAuth && !effectiveValuePrefix && !isCustomProvider && matchedProvider.service
              ? `Sent directly in the ${matchedProvider.service.field} header.`
              : undefined
          }
        />
      )}

      {/* Optional Host-Pinned Test Probe Path for Custom Connections */}
      {!registration && isCustomProvider && (
        <label className="grid gap-1.5 text-sm font-medium">
          <span>Test probe path (optional)</span>
          <Input
            name="probePath"
            placeholder="/v1/me or /health"
            autoComplete="off"
            className="font-mono text-xs sm:text-sm"
          />
          <span className="text-xs font-normal text-muted-foreground">
            Relative GET path on the primary API host used when clicking Test.
          </span>
        </label>
      )}

      <p className="text-xs text-muted-foreground">
        Only you can manage this connection until you add another maintainer.
        {isInteractive && " Each viewer connects their own account."}
        {isClientCreds && " Machine tokens are cached per org and refreshed automatically."}
        {isAwsOidcKind && " Ephemeral STS credentials are cached per org and auto-refreshed before expiry."}
      </p>
    </div>
  );
}
