import { FlamingoError } from "./errors.ts";

/**
 * Single source of truth for AWS partition, IAM Role ARN, region, and SSRF-safe
 * AWS service endpoint host classification & SigV4 signing target resolution.
 *
 * Shared by `@flamingo/protocol` schema validation and `@flamingo/core` SigV4 signing.
 */

export const AWS_PARTITIONS = ["aws", "aws-cn", "aws-us-gov"] as const;
export type AwsPartition = (typeof AWS_PARTITIONS)[number];

/** Standard AWS region identifier (e.g. `us-east-1`, `eu-central-2`, `us-gov-west-1`, `cn-north-1`). */
export const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

/** IAM role ARN across commercial, China, and GovCloud partitions (no trailing slash). */
export const AWS_IAM_ROLE_ARN_PATTERN =
  /^arn:(aws|aws-cn|aws-us-gov):iam::(\d{12}):role\/([\w+=,.@/-]{1,512})$/;

const AWS_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const AWS_SERVICE_LABEL_PATTERN = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const S3_LEGACY_DASH_REGION_PATTERN = /^s3(?:-fips)?-([a-z]{2}(?:-[a-z]+)+-\d+)$/;
const S3_BUCKET_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IPV4_PATTERN = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Global AWS service endpoints in the commercial (`aws`) partition, signed against `us-east-1`. */
const AWS_GLOBAL_SERVICES: Readonly<Record<string, { service: string; signingRegion: string }>> = {
  iam: { service: "iam", signingRegion: "us-east-1" },
  sts: { service: "sts", signingRegion: "us-east-1" },
  ce: { service: "ce", signingRegion: "us-east-1" },
  cloudfront: { service: "cloudfront", signingRegion: "us-east-1" },
  route53: { service: "route53", signingRegion: "us-east-1" },
  waf: { service: "waf", signingRegion: "us-east-1" },
  organizations: { service: "organizations", signingRegion: "us-east-1" },
  support: { service: "support", signingRegion: "us-east-1" },
  globalaccelerator: { service: "globalaccelerator", signingRegion: "us-east-1" },
  budgets: { service: "budgets", signingRegion: "us-east-1" },
  shield: { service: "shield", signingRegion: "us-east-1" },
  chime: { service: "chime", signingRegion: "us-east-1" },
};

/** Endpoint prefix to SigV4 signing name overrides when they differ. */
const AWS_SIGNING_SERVICE_ALIASES: Readonly<Record<string, string>> = {
  email: "ses",
  "bedrock-runtime": "bedrock",
  "bedrock-agent": "bedrock",
  "bedrock-agent-runtime": "bedrock",
};

/** Known two-label AWS regional endpoint prefixes (`<subservice>.<service>.<region>`). */
const AWS_SUBSERVICE_PREFIX_ALIASES: Readonly<Record<string, string>> = {
  "api.ecr": "ecr",
  "streams.dynamodb": "dynamodb",
  "runtime.sagemaker": "sagemaker",
};

const DISALLOWED_SERVICE_LABELS = new Set(["dualstack", "fips", "compute", "elb", "s3-website"]);

export interface ParsedAwsIamRoleArn {
  partition: AwsPartition;
  accountId: string;
  /** Full role path and name after `role/`. */
  rolePathAndName: string;
  /** Leaf role name (after the last `/`, if any). */
  roleName: string;
}

export interface ValidatedAwsServiceHost {
  host: string;
  /** Service name placed in the SigV4 credential scope (e.g. `s3`, `ec2`, `logs`, `monitoring`). */
  service: string;
  /** Region placed in the SigV4 credential scope (e.g. `us-east-1` for commercial global endpoints). */
  signingRegion: string;
  /** AWS partition matching both the connection region and the validated endpoint. */
  partition: AwsPartition;
}

/** Parse and validate an AWS IAM Role ARN, returning `null` if malformed. */
export function parseAwsIamRoleArn(roleArn: string): ParsedAwsIamRoleArn | null {
  const match = AWS_IAM_ROLE_ARN_PATTERN.exec(roleArn);
  if (!match) return null;
  const partition = match[1] as AwsPartition;
  const accountId = match[2]!;
  const rolePathAndName = match[3]!;
  if (
    rolePathAndName.startsWith("/") ||
    rolePathAndName.endsWith("/") ||
    rolePathAndName.includes("//")
  ) {
    return null;
  }
  const slashIdx = rolePathAndName.lastIndexOf("/");
  const roleName = slashIdx === -1 ? rolePathAndName : rolePathAndName.slice(slashIdx + 1);
  if (!roleName) return null;
  return { partition, accountId, rolePathAndName, roleName };
}

export function isValidAwsIamRoleArn(roleArn: string): boolean {
  return parseAwsIamRoleArn(roleArn) !== null;
}

export function isValidAwsRegion(region: string): boolean {
  return AWS_REGION_PATTERN.test(region);
}

/** Infer the AWS partition for a validated region name. */
export function partitionForAwsRegion(region: string): AwsPartition {
  if (region.startsWith("cn-")) return "aws-cn";
  if (region.startsWith("us-gov-")) return "aws-us-gov";
  return "aws";
}

/** Public DNS suffix for an AWS partition (`amazonaws.com.cn` for `aws-cn`, else `amazonaws.com`). */
export function awsEndpointSuffix(partition: AwsPartition): string {
  return partition === "aws-cn" ? "amazonaws.com.cn" : "amazonaws.com";
}

function isValidS3BucketName(name: string): boolean {
  return (
    S3_BUCKET_NAME_PATTERN.test(name) &&
    !name.includes("..") &&
    !name.includes(".-") &&
    !name.includes("-.") &&
    !IPV4_PATTERN.test(name)
  );
}

/**
 * Pure non-throwing classifier for AWS service hostnames within `connectionRegion`'s partition.
 * Returns the SigV4 `{ host, service, signingRegion, partition }` target or `null` if rejected.
 */
export function classifyAwsServiceHost(
  host: string,
  connectionRegion: string,
): ValidatedAwsServiceHost | null {
  if (!AWS_REGION_PATTERN.test(connectionRegion)) return null;

  const normalizedHost = host.toLowerCase();
  if (
    !normalizedHost ||
    normalizedHost.length > 253 ||
    normalizedHost !== host.trim().toLowerCase() ||
    !AWS_HOST_PATTERN.test(normalizedHost)
  ) {
    return null;
  }

  const partition = partitionForAwsRegion(connectionRegion);
  const suffix = awsEndpointSuffix(partition);
  const dotSuffix = `.${suffix}`;
  if (!normalizedHost.endsWith(dotSuffix)) return null;

  const prefix = normalizedHost.slice(0, -dotSuffix.length);
  const labels = prefix.split(".");

  // GovCloud global IAM endpoint: iam.us-gov.amazonaws.com / iam-fips.us-gov.amazonaws.com
  if (
    partition === "aws-us-gov" &&
    labels.length === 2 &&
    labels[1] === "us-gov" &&
    (labels[0] === "iam" || labels[0] === "iam-fips")
  ) {
    return { host: normalizedHost, service: "iam", signingRegion: "us-gov-west-1", partition };
  }

  // Single-label endpoints: legacy dash S3 (`s3-<region>.amazonaws.com`) or commercial global services
  if (labels.length === 1) {
    const label = labels[0]!;
    const s3Dash = S3_LEGACY_DASH_REGION_PATTERN.exec(label);
    if (s3Dash) {
      const hostRegion = s3Dash[1]!;
      if (partitionForAwsRegion(hostRegion) !== partition) return null;
      return { host: normalizedHost, service: "s3", signingRegion: hostRegion, partition };
    }
    if (partition === "aws") {
      if (label === "s3" || label === "s3-fips") {
        return { host: normalizedHost, service: "s3", signingRegion: connectionRegion, partition };
      }
      const baseGlobal = label.endsWith("-fips") ? label.slice(0, -"-fips".length) : label;
      const globalEntry = AWS_GLOBAL_SERVICES[baseGlobal];
      if (globalEntry) {
        return {
          host: normalizedHost,
          service: globalEntry.service,
          signingRegion: globalEntry.signingRegion,
          partition,
        };
      }
    }
    return null;
  }

  const lastLabel = labels.at(-1)!;

  // Virtual-hosted S3 bucket on legacy commercial endpoint: <bucket>.s3.amazonaws.com
  if (partition === "aws" && lastLabel === "s3") {
    const bucket = labels.slice(0, -1).join(".");
    return isValidS3BucketName(bucket)
      ? { host: normalizedHost, service: "s3", signingRegion: connectionRegion, partition }
      : null;
  }

  // Virtual-hosted S3 bucket with legacy dash region: <bucket>.s3-<region>.amazonaws.com(.cn)
  const s3Dash = S3_LEGACY_DASH_REGION_PATTERN.exec(lastLabel);
  if (s3Dash) {
    const hostRegion = s3Dash[1]!;
    const bucket = labels.slice(0, -1).join(".");
    return partitionForAwsRegion(hostRegion) === partition && isValidS3BucketName(bucket)
      ? { host: normalizedHost, service: "s3", signingRegion: hostRegion, partition }
      : null;
  }

  // Remaining valid endpoints must end in a regional label matching the connection's partition
  if (!AWS_REGION_PATTERN.test(lastLabel) || partitionForAwsRegion(lastLabel) !== partition) {
    return null;
  }
  const hostRegion = lastLabel;
  const serviceLabels = labels.slice(0, -1);

  // S3 dualstack (bare or virtual-hosted bucket): [bucket.]s3[-fips].dualstack.<region>
  if (
    serviceLabels.length >= 2 &&
    serviceLabels.at(-1) === "dualstack" &&
    (serviceLabels.at(-2) === "s3" || serviceLabels.at(-2) === "s3-fips")
  ) {
    return serviceLabels.length === 2 || isValidS3BucketName(serviceLabels.slice(0, -2).join("."))
      ? { host: normalizedHost, service: "s3", signingRegion: hostRegion, partition }
      : null;
  }

  // S3 regional (bare or virtual-hosted bucket): [bucket.]s3[-fips].<region>
  if (serviceLabels.at(-1) === "s3" || serviceLabels.at(-1) === "s3-fips") {
    return serviceLabels.length === 1 || isValidS3BucketName(serviceLabels.slice(0, -1).join("."))
      ? { host: normalizedHost, service: "s3", signingRegion: hostRegion, partition }
      : null;
  }

  // Known two-label regional subservice endpoints (e.g. api.ecr.<region>, streams.dynamodb.<region>)
  if (serviceLabels.length === 2) {
    const subservice = AWS_SUBSERVICE_PREFIX_ALIASES[`${serviceLabels[0]}.${serviceLabels[1]}`];
    if (subservice) {
      return { host: normalizedHost, service: subservice, signingRegion: hostRegion, partition };
    }
  }

  // Standard regional or dualstack endpoint: <service>[-fips][.dualstack].<region>
  let rawService: string | null = null;
  if (serviceLabels.length === 1) {
    rawService = serviceLabels[0]!;
  } else if (serviceLabels.length === 2 && serviceLabels[1] === "dualstack") {
    rawService = serviceLabels[0]!;
  }

  if (rawService) {
    const baseService = rawService.endsWith("-fips")
      ? rawService.slice(0, -"-fips".length)
      : rawService;
    if (
      AWS_SERVICE_LABEL_PATTERN.test(baseService) &&
      !baseService.includes("--") &&
      !DISALLOWED_SERVICE_LABELS.has(baseService) &&
      !baseService.startsWith("s3-website")
    ) {
      const service = AWS_SIGNING_SERVICE_ALIASES[baseService] ?? baseService;
      return { host: normalizedHost, service, signingRegion: hostRegion, partition };
    }
  }

  return null;
}

/**
 * Strictly validate that `host` is a standard AWS service endpoint in `connectionRegion`'s
 * partition and derive its SigV4 `{ service, signingRegion, partition }` signing target.
 *
 * Prevents SSRF (non-AWS domains, IP literals, ports, userinfo, cross-partition endpoints,
 * and customer-controlled EC2/ELB/S3-website hostnames). Service-level authorization is
 * enforced by the assumed AWS IAM role's policy.
 */
export function validateAwsServiceHost(
  host: string,
  connectionRegion: string,
): ValidatedAwsServiceHost {
  if (!AWS_REGION_PATTERN.test(connectionRegion)) {
    throw new FlamingoError("INVALID_QUERY", `'${connectionRegion}' is not a valid AWS region.`, {
      details: { region: connectionRegion },
      hint: "Pass a standard AWS region such as 'us-east-1', 'eu-west-1', or 'ap-southeast-2'.",
    });
  }

  const normalizedHost = host.toLowerCase();
  if (
    !normalizedHost ||
    normalizedHost.length > 253 ||
    normalizedHost !== host.trim().toLowerCase() ||
    !AWS_HOST_PATTERN.test(normalizedHost)
  ) {
    throw new FlamingoError("INVALID_QUERY", `'${host}' is not a valid AWS service hostname.`, {
      details: { host },
      hint: "Provide a bare HTTPS AWS hostname without scheme, port, or path (for example, 's3.us-east-1.amazonaws.com').",
    });
  }

  const classified = classifyAwsServiceHost(normalizedHost, connectionRegion);
  if (classified) return classified;

  const partition = partitionForAwsRegion(connectionRegion);
  throw new FlamingoError(
    "FORBIDDEN_SCOPE",
    `Host '${normalizedHost}' is not a valid AWS service endpoint for partition '${partition}' (connection region '${connectionRegion}').`,
    {
      details: { host: normalizedHost, region: connectionRegion, partition },
      hint: "Target a standard AWS service hostname (for example, 's3.us-east-1.amazonaws.com') in the same AWS partition as the connection.",
    },
  );
}

/** Check whether `host` is a valid AWS service endpoint in `region`'s partition (SSRF-safe). */
export function isAllowedAwsOidcHost(host: string, region: string): boolean {
  return classifyAwsServiceHost(host, region) !== null;
}

/** Check whether a hostname is a valid AWS service endpoint in any AWS partition. */
export function isAwsServiceEndpointHost(host: string): boolean {
  const normalized = host.toLowerCase();
  if (normalized.endsWith(".amazonaws.com.cn")) {
    return isAllowedAwsOidcHost(normalized, "cn-north-1");
  }
  if (normalized.endsWith(".amazonaws.com")) {
    return (
      isAllowedAwsOidcHost(normalized, "us-east-1") ||
      isAllowedAwsOidcHost(normalized, "us-gov-west-1")
    );
  }
  return false;
}
