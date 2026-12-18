import {
  AWS_OIDC_DEFAULT_AUDIENCE,
  type AwsOidcServiceId,
} from "@flamingo/protocol";
import {
  buildAwsOidcTrustPolicy,
  parseAwsIamRoleArn,
  partitionForAwsRegion,
} from "@flamingo/core";
import { DEFAULT_AWS_OIDC_SERVICES } from "./connection-helpers";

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

export function buildAwsPreviewTrustPolicyJson({
  issuer,
  subject,
  audience,
  roleArn,
  region,
}: {
  issuer: string;
  subject: string;
  audience: string;
  roleArn: string;
  region: string;
}): string {
  if (!issuer.startsWith("https://")) return "";
  const parsedRole = parseAwsIamRoleArn(roleArn.trim());
  const awsPartition = partitionForAwsRegion(region);
  try {
    const policy = buildAwsOidcTrustPolicy({
      issuer,
      subject,
      audience: audience.trim() || AWS_OIDC_DEFAULT_AUDIENCE,
      ...(parsedRole
        ? { accountId: parsedRole.accountId, partition: parsedRole.partition }
        : { partition: awsPartition }),
    });
    return JSON.stringify(policy, null, 2);
  } catch {
    return "";
  }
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
