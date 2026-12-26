import type { AwsCredentials } from "@flamingo/core";
import { FlamingoError } from "@flamingo/protocol";

const ACCESS_KEY_ID = /^[A-Z0-9]{16,128}$/;
const SECRET_ACCESS_KEY = /^[^\s:]{16,128}$/;
/** What AWS starts the ID of a temporary key with. It works only with its session token, and only for hours. */
const TEMPORARY_KEY_PREFIX = "ASIA";

function splitSecret(secret: string): { accessKeyId: unknown; secretAccessKey: unknown } {
  if (secret.startsWith("{")) {
    try {
      const { accessKeyId, secretAccessKey } = JSON.parse(secret) as Record<string, unknown>;
      return { accessKeyId, secretAccessKey };
    } catch {
      throw new FlamingoError("INVALID_QUERY", "The AWS access key secret is malformed JSON.");
    }
  }
  const separator = secret.indexOf(":");
  if (separator < 0) return { accessKeyId: secret, secretAccessKey: "" };
  return { accessKeyId: secret.slice(0, separator).trim(), secretAccessKey: secret.slice(separator + 1).trim() };
}

/** Read an `aws_access_key` connection's secret: `ACCESS_KEY_ID:SECRET_ACCESS_KEY`, or JSON `{ accessKeyId, secretAccessKey }`. */
export function parseAwsAccessKey(secret: string): AwsCredentials {
  const { accessKeyId, secretAccessKey } = splitSecret(secret);
  if (typeof accessKeyId !== "string" || !ACCESS_KEY_ID.test(accessKeyId)) {
    throw new FlamingoError("INVALID_QUERY", "Supply a valid AWS access key ID (it usually starts with AKIA).");
  }
  if (accessKeyId.startsWith(TEMPORARY_KEY_PREFIX)) {
    throw new FlamingoError("INVALID_QUERY", "Temporary AWS access keys (ASIA...) expire and cannot be stored.", {
      hint: "Create a long-lived access key for an IAM user, or connect an IAM role with keyless OIDC.",
    });
  }
  if (typeof secretAccessKey !== "string" || !SECRET_ACCESS_KEY.test(secretAccessKey)) {
    throw new FlamingoError("INVALID_QUERY", "Supply the secret access key that belongs to this AWS access key ID.");
  }
  return { accessKeyId, secretAccessKey };
}
