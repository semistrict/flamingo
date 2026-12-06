import { z } from "zod";

/**
 * Customer-managed encryption keys. Every database has its own random data key; a key provider
 * wraps it. `platform` (the default) wraps with a key Flamingo derives per organization;
 * `aws-kms` wraps with the organization's own AWS KMS key, reached through OIDC federation.
 */

export const KEY_PROVIDERS = ["platform", "aws-kms"] as const;
export type KeyProviderId = (typeof KEY_PROVIDERS)[number];

/** The `aud` of workload identity tokens unless the organization chooses another. */
export const DEFAULT_WORKLOAD_AUDIENCE = "sts.amazonaws.com";

/** The `sub` of an organization's workload identity tokens (what its role trust policy names). */
export function workloadSubject(orgId: string): string {
  return `org:${orgId}`;
}

const AWS_PARTITION = "(aws|aws-cn|aws-us-gov)";
/** A KMS key ARN (aliases are refused: what they point to can change under wrapped keys). */
export const AWS_KMS_KEY_ARN_PATTERN = new RegExp(`^arn:${AWS_PARTITION}:kms:([a-z]{2}(?:-[a-z]+)+-\\d):(\\d{12}):key/[A-Za-z0-9-]{1,128}$`);
export const AWS_IAM_ROLE_ARN_PATTERN = new RegExp(`^arn:${AWS_PARTITION}:iam::(\\d{12}):role/[\\w+=,.@/-]{1,512}$`);

/** The partition and region of a KMS key ARN, or `null` if it is not one. */
export function parseAwsKmsKeyArn(arn: string): { partition: string; region: string; accountId: string } | null {
  const m = AWS_KMS_KEY_ARN_PATTERN.exec(arn);
  return m ? { partition: m[1]!, region: m[2]!, accountId: m[3]! } : null;
}

export const OrgEncryptionSetInputSchema = z
  .object({
    provider: z.literal("aws-kms"),
    keyArn: z
      .string()
      .regex(AWS_KMS_KEY_ARN_PATTERN, "Expected a KMS key ARN: arn:aws:kms:<region>:<account>:key/<key-id> (not an alias)."),
    roleArn: z.string().regex(AWS_IAM_ROLE_ARN_PATTERN, "Expected an IAM role ARN: arn:aws:iam::<account>:role/<name>."),
    /** Defaults to the key's region; when given it must match it. */
    region: z.string().min(1).optional(),
    /** The `aud` Flamingo's tokens carry (the client ID of Flamingo's identity provider in IAM). */
    audience: z.string().min(1).max(256).optional(),
  })
  .superRefine((input, ctx) => {
    const key = parseAwsKmsKeyArn(input.keyArn);
    const rolePartition = AWS_IAM_ROLE_ARN_PATTERN.exec(input.roleArn)?.[1];
    if (key && input.region !== undefined && input.region !== key.region) {
      ctx.addIssue({ code: "custom", path: ["region"], message: `The key is in ${key.region}; omit region or pass that.` });
    }
    if (key && rolePartition && rolePartition !== key.partition) {
      ctx.addIssue({ code: "custom", path: ["roleArn"], message: "The role and the key must be in the same AWS partition." });
    }
  });
export type OrgEncryptionSetInput = z.output<typeof OrgEncryptionSetInputSchema>;

/** What a customer puts in their role's trust policy so it trusts this organization's tokens. */
export interface WorkloadTrust {
  /** Flamingo's OIDC issuer URL: add it to IAM as an OpenID Connect identity provider. */
  issuer: string;
  /** The token `sub`: `org:<orgId>`. */
  subject: string;
  /** The token `aud`. */
  audience: string;
}

/** A database whose data key is not yet wrapped by the organization's current provider. */
export interface PendingRewrap {
  databaseId: string;
  attempts: number;
  lastError: string | null;
}

/**
 * A database re-encrypting the data it held before its data key moved to a customer-managed key.
 * Its data stays readable and queryable meanwhile (equality queries scan until its index is rebuilt).
 */
export interface PendingDataEncryption {
  databaseId: string;
  /** Rows not yet re-encrypted, counting each file (object in asset storage) not yet re-encrypted as one. */
  remainingRows: number;
  /** Why the last attempt failed (e.g. the key refused), or `null`. */
  lastError: string | null;
  updatedAt: string;
}

/** An organization's encryption configuration (never key material). */
export interface OrgEncryptionConfig {
  provider: KeyProviderId;
  /** The KMS key ARN for `aws-kms`; `null` for `platform`. */
  keyRef: string | null;
  roleArn: string | null;
  region: string | null;
  audience: string | null;
  /**
   * `rewrapping` while databases still have data keys wrapped by a previous provider, then
   * `encrypting` while databases re-encrypt the data they held before, then `active`.
   */
  status: "active" | "rewrapping" | "encrypting";
  enabledAt: string | null;
  lastVerifiedAt: string | null;
  lastError: string | null;
  /** Values for the role trust policy (also returned before any customer key is set). */
  trust: WorkloadTrust;
  rewrap: { pending: PendingRewrap[] };
  dataEncryption: { pending: PendingDataEncryption[] };
}
