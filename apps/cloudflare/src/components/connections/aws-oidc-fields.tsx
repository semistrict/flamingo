import { useEffect, useMemo, useState } from "react";
import { ShieldCheck } from "lucide-react";
import {
  AWS_OIDC_DEFAULT_AUDIENCE,
  AWS_OIDC_DEFAULT_DURATION_SECONDS,
  type AwsOidcServiceId,
  type ConnectionRegistration as Registration,
} from "@flamingo/protocol";
import { AWS_SERVICES, partitionForAwsRegion } from "@flamingo/core";
import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { SelectField } from "../ui/select";
import { buildAwsPreviewTrustPolicyJson } from "./agent-instructions";
import { AWS_PICKER_SERVICES, AWS_REGION_OPTIONS } from "./connection-helpers";
import { AwsTrustPolicyPanel, HostChips } from "./shared-ui";

export interface AwsOidcFieldsProps {
  awsDraft?: Extract<Registration, { kind: "aws_oidc" }>;
  readOnly: boolean;
  region: string;
  onRegionChange: (nextRegion: string) => void;
  services: readonly AwsOidcServiceId[];
  onServicesChange: (updater: (prev: AwsOidcServiceId[]) => AwsOidcServiceId[]) => void;
  derivedAwsHosts: readonly string[];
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
  services,
  onServicesChange,
  derivedAwsHosts,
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

  const awsPartition = partitionForAwsRegion(region);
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
      {services.map((svc) => (
        <input key={svc} type="hidden" name="services" value={svc} />
      ))}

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
          onValueChange={(next) => {
            onRegionChange(next);
            if (partitionForAwsRegion(next) === "aws-us-gov") {
              onServicesChange((prev) => prev.filter((svc) => svc !== "ce"));
            }
          }}
          options={AWS_REGION_OPTIONS}
          disabled={readOnly}
          aria-label="AWS Region"
        />
      </div>

      <div className="min-w-0 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">Allowed AWS services</span>
          <span className="text-xs text-muted-foreground">
            {services.length} selected
          </span>
        </div>
        <div className="grid min-w-0 grid-cols-1 gap-1.5 rounded-xl border border-border/80 bg-muted/20 p-2.5 sm:grid-cols-2">
          {AWS_PICKER_SERVICES.map((serviceId) => {
            const descriptor = AWS_SERVICES[serviceId];
            const unsupportedInPartition = serviceId === "ce" && awsPartition === "aws-us-gov";
            const checked = services.includes(serviceId);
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
                  disabled={readOnly || unsupportedInPartition}
                  onCheckedChange={(next) => {
                    onServicesChange((prev) =>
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
        {services.length === 0 && (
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
        services={services}
        isPreview
      />
    </div>
  );
}
