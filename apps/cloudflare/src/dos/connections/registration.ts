import { FlamingoError, type AuthContext } from "@flamingo/protocol";
import {
  buildAwsOidcTrustPolicy,
  parseAwsIamRoleArn,
  validateAwsServiceHost,
} from "@flamingo/core";
import { orgMemberOnly } from "../../auth.ts";
import { toBase64Utf8 } from "../../oauth-tokens.ts";
import { workloadConnectionSubject } from "../../workload-identity.ts";
import type { AwsOidcSummary, Consumer, Registration } from "./schema.ts";

export function denied(message = "This connection needs a current grant from its maintainer."): never {
  throw new FlamingoError("FORBIDDEN_SCOPE", message);
}

export function isManagementUserAuth(auth: AuthContext): boolean {
  if (auth.isGuest || auth.member?.isGuest || auth.member?.roles.includes("guest")) return false;
  return Boolean(
    auth.uid && auth.member && auth.principalType === "user" && !auth.agent && !auth.bindingId &&
    !auth.roleSimulation && !auth.claims?.act && !auth.extensionId && !auth.session &&
    (!auth.actorAgent || auth.scopes.includes("connections:manage")),
  );
}

export function isPersonalUserAuth(auth: AuthContext): boolean {
  return Boolean(
    auth.uid && auth.member && auth.principalType === "user" && !auth.agent && !auth.actorAgent &&
    !auth.bindingId && !auth.roleSimulation && !auth.claims?.act && !auth.session,
  );
}

export function managementUser(auth: AuthContext): string {
  return accountUser(orgMemberOnly(auth));
}

/** Personal account cleanup also permits explicitly authorized delegated logins. */
export function accountUser(auth: AuthContext): string {
  if (!auth.uid || !auth.member || auth.principalType !== "user" || auth.agent || auth.bindingId ||
      auth.roleSimulation || auth.claims?.act || auth.extensionId || auth.session ||
      (auth.actorAgent && !auth.scopes.includes("connections:manage"))) {
    return denied("Use a user login authorized to manage connections.");
  }
  return auth.uid;
}

export function personalUser(auth: AuthContext): string {
  if (!auth.uid || !auth.member || auth.principalType !== "user" || auth.agent || auth.actorAgent ||
      auth.bindingId || auth.roleSimulation || auth.claims?.act || auth.session) {
    return denied("Use a signed-in personal session to authorize this account.");
  }
  return auth.uid;
}

export function isOAuth(reg: Registration) {
  return reg.kind === "oauth2";
}

export function isClientCredentials(
  reg: Registration,
): reg is Extract<Registration, { kind: "oauth2" }> & { grantType: "client_credentials" } {
  return reg.kind === "oauth2" && reg.grantType === "client_credentials";
}

export function isUserOAuth(reg: Registration): boolean {
  return reg.kind === "oauth2" && reg.grantType !== "client_credentials";
}

export function isAwsOidc(
  reg: Registration,
): reg is Extract<Registration, { kind: "aws_oidc" }> {
  return reg.kind === "aws_oidc";
}

export function buildAwsRoleSessionName(connectionName: string): string {
  const sanitized = `flamingo-${connectionName}`.replace(/[^\w+=,.@-]/g, "-").slice(0, 64);
  return sanitized.length >= 2 ? sanitized : "flamingo";
}

export function buildAwsOidcSummary(
  orgId: string,
  instanceId: string,
  registration: Extract<Registration, { kind: "aws_oidc" }>,
  issuer: string,
): AwsOidcSummary {
  const normalizedIssuer = issuer.trim().replace(/\/+$/, "");
  const subject = workloadConnectionSubject(orgId, instanceId);
  const audience = registration.audience;
  const parsedRole = parseAwsIamRoleArn(registration.roleArn);
  let trustPolicyJson = "";
  if (normalizedIssuer.startsWith("https://")) {
    try {
      const policy = buildAwsOidcTrustPolicy({
        issuer: normalizedIssuer,
        subject,
        audience,
        ...(parsedRole ? { accountId: parsedRole.accountId, partition: parsedRole.partition } : {}),
      });
      trustPolicyJson = JSON.stringify(policy, null, 2);
    } catch {
      trustPolicyJson = "";
    }
  }
  return { issuer: normalizedIssuer, subject, audience, trustPolicyJson };
}

/** Encode a sealed `basic` secret (`username:password` or JSON `{ username, password }`) per RFC 7617. */
export function encodeBasicSecret(secret: string): string {
  if (secret.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(secret);
    } catch {
      throw new FlamingoError("INVALID_QUERY", "Basic auth secret JSON is malformed.");
    }
    if (
      parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).username === "string" &&
      typeof (parsed as Record<string, unknown>).password === "string"
    ) {
      const { username, password } = parsed as { username: string; password: string };
      if (/[\r\n\0:]/.test(username) || /[\r\n\0]/.test(password)) {
        throw new FlamingoError("INVALID_QUERY", "Basic auth username cannot contain ':' or control characters.");
      }
      if (!username && !password) {
        throw new FlamingoError("INVALID_QUERY", "Supply a username or password for HTTP Basic auth.");
      }
      return toBase64Utf8(`${username}:${password}`);
    }
    throw new FlamingoError("INVALID_QUERY", "Basic auth secret JSON must contain string username and password fields.");
  }
  if (/[\r\n\0]/.test(secret)) {
    throw new FlamingoError("INVALID_QUERY", "Basic auth secret cannot contain control characters.");
  }
  return toBase64Utf8(secret.includes(":") ? secret : `${secret}:`);
}

/** Parse and strictly validate a sealed `headers` JSON object against the registered header allowlist. */
export function parseHeadersSecret(fields: readonly string[], secret: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new FlamingoError("INVALID_QUERY", "Multi-header secret must be a JSON object mapping each registered header to its value.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FlamingoError("INVALID_QUERY", "Multi-header secret must be a JSON object.");
  }
  const raw = parsed as Record<string, unknown>;
  const allowed = new Set(fields);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new FlamingoError("INVALID_QUERY", `Unexpected header '${key}' in multi-header secret.`);
    }
  }
  const out: Record<string, string> = {};
  for (const field of fields) {
    const value = raw[field];
    if (typeof value !== "string" || !value || /[\r\n\0]/.test(value)) {
      throw new FlamingoError("INVALID_QUERY", `Header '${field}' must have a non-empty single-line string value.`);
    }
    out[field] = value;
  }
  return out;
}

export function validateConnectionSecret(registration: Registration, secret?: string): void {
  if (isAwsOidc(registration)) {
    if (secret !== undefined && secret.length > 0) {
      throw new FlamingoError("INVALID_QUERY", "Keyless AWS OIDC connections do not accept a static secret.");
    }
    return;
  }
  if (secret === undefined || secret.length === 0) {
    throw new FlamingoError("INVALID_QUERY", "Supply a credential secret for this connection.");
  }
  if (registration.kind === "basic") {
    encodeBasicSecret(secret);
  } else if (registration.kind === "headers") {
    parseHeadersSecret(registration.fields, secret);
  }
}

export function checkConsumer(name: string, registration: Registration, consumer: Consumer) {
  const { hosts, auth, methods } = consumer.api;
  if (!hosts.length || auth.type !== "connection" || auth.name !== name) denied();
  if (isAwsOidc(registration)) {
    for (const host of hosts) {
      try {
        validateAwsServiceHost(host, registration.region, registration.services);
      } catch (err) {
        denied(err instanceof FlamingoError ? err.message : undefined);
      }
    }
  } else {
    const allowed = registration.hosts ?? [registration.host];
    if (!hosts.every(host => allowed.includes(host))) denied();
  }
  if (!isOAuth(registration) && auth.scopes.length) denied("Only OAuth connections accept scopes.");
  if (auth.tools.length && (methods.length !== 1 || methods[0] !== "POST")) denied("MCP tools require POST only.");
  if (auth.allowedOperations?.some(rule => rule.hosts?.some(host => !hosts.includes(host)))) {
    denied("Allowed operation rules may only reference hosts declared by the API.");
  }
}
