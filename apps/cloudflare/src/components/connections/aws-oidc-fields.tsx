import { useEffect, useMemo, useState } from "react";
import { ShieldCheck } from "lucide-react";
import {
  AWS_OIDC_DEFAULT_AUDIENCE,
  AWS_OIDC_DEFAULT_DURATION_SECONDS,
  type ConnectionRegistration as Registration,
} from "@flamingo/protocol";
import { Input } from "../ui/input";
import { SelectField } from "../ui/select";
import { buildAwsPreviewTrustPolicyJson } from "./agent-instructions";
import { AWS_REGION_OPTIONS } from "./connection-helpers";
import { AwsTrustPolicyPanel } from "./shared-ui";

export interface AwsOidcFieldsProps {
  awsDraft?: Extract<Registration, { kind: "aws_oidc" }>;
  readOnly: boolean;
  region: string;
  onRegionChange: (nextRegion: string) => void;
  effectiveWorkloadIssuer: string;
  orgId?: string;
  connectionName: string;
  resetToken: number;
}

export function AwsOidcFields({
  awsDraft,
  readOnly,
  region,
  onRegionChange,
  effectiveWorkloadIssuer,
  orgId,
  connectionName,
  resetToken,
}: AwsOidcFieldsProps) {
  const [awsRoleArn, setAwsRoleArn] = useState(() => awsDraft?.roleArn ?? "");
  const [awsAudience, setAwsAudience] = useState(
    () => awsDraft?.audience ?? AWS_OIDC_DEFAULT_AUDIENCE,
  );
  const [awsDurationSeconds, setAwsDurationSeconds] = useState(
    () => String(awsDraft?.durationSeconds ?? AWS_OIDC_DEFAULT_DURATION_SECONDS),
  );

  useEffect(() => {
    if (awsDraft) {
      setAwsRoleArn(awsDraft.roleArn);
      setAwsAudience(awsDraft.audience);
      setAwsDurationSeconds(String(awsDraft.durationSeconds));
      return;
    }
    setAwsRoleArn("");
    setAwsAudience(AWS_OIDC_DEFAULT_AUDIENCE);
    setAwsDurationSeconds(String(AWS_OIDC_DEFAULT_DURATION_SECONDS));
  }, [awsDraft, resetToken]);

  const awsPreviewSubject = `org:${orgId || "<ORG_ID>"}:connection:<assigned-on-create>`;
  const awsPreviewTrustPolicyJson = useMemo(
    () =>
      buildAwsPreviewTrustPolicyJson({
        issuer: effectiveWorkloadIssuer,
        subject: awsPreviewSubject,
        audience: awsAudience,
        roleArn: awsRoleArn,
        region,
      }),
    [awsAudience, awsPreviewSubject, awsRoleArn, effectiveWorkloadIssuer, region],
  );

  return (
    <div className="min-w-0 space-y-4">
      <input type="hidden" name="region" value={region} />

      <div className="flex items-start gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0" />
        <span>
          <strong>Keyless OIDC · Zero static keys.</strong> Flamingo mints a short-lived RS256 OIDC JWT pinned to this connection&rsquo;s immutable subject, assumes your IAM role via AWS STS, caches ephemeral credentials, and signs requests with SigV4. Your IAM role policy controls which AWS services and resources can be called.
        </span>
      </div>

      <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-medium">
        <span>IAM Role ARN</span>
        <Input
          name="roleArn"
          required
          value={awsRoleArn}
          onChange={(e) => setAwsRoleArn(e.target.value)}
          readOnly={readOnly}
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
          value={region}
          onValueChange={onRegionChange}
          options={AWS_REGION_OPTIONS}
          disabled={readOnly}
          aria-label="AWS Region"
        />
      </div>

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
              readOnly={readOnly}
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
              readOnly={readOnly}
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
        connectionName={connectionName}
        region={region}
        isPreview
      />
    </div>
  );
}
