import {
  FlamingoError,
  resolveOAuthConfig,
  type AuthContext,
} from "@flamingo/protocol";
import {
  assumeRoleWithWebIdentity,
  type AwsTemporaryCredentials,
} from "@flamingo/core";
import type { DatabaseKeyring, SealedValue } from "../database-keyring.ts";
import { requestTokens } from "../../oauth-tokens.ts";
import { workloadConnectionSubject } from "../../workload-identity.ts";
import { resolveConsumer } from "./inspection.ts";
import {
  buildAwsRoleSessionName,
  denied,
  isAwsOidc,
  isClientCredentials,
  managementUser,
} from "./registration.ts";
import {
  readConnectionRow,
  type AwsOidcDeps,
  type Consumer,
  type DiscoveryCredentialResult,
  type Registration,
} from "./schema.ts";

const CLIENT_TOKEN_REFRESH_MARGIN_MS = 60_000;
/** Safe default TTL (5 minutes) when an OAuth `client_credentials` response omits `expires_in`. */
const CLIENT_TOKEN_DEFAULT_TTL_MS = 300_000;
const AWS_STS_REFRESH_MARGIN_MS = 120_000;
const AWS_STS_SCOPE_KEY = "__aws_sts__";

export interface CredentialStoreDeps {
  storage: DurableObjectStorage;
  keys: DatabaseKeyring;
  awsOidc?: AwsOidcDeps;
  tokenRefresh: Map<string, Promise<string>>;
  awsRefresh: Map<string, Promise<AwsTemporaryCredentials>>;
}

async function fetchClientToken(
  deps: CredentialStoreDeps,
  name: string,
  registration: Extract<Registration, { kind: "oauth2" }>,
  revision: string,
  clientSecret: string,
  requestedScopes: readonly string[],
  forceRefresh = false,
): Promise<string> {
  const scopes = requestedScopes.length
    ? [...new Set(requestedScopes)].sort()
    : [...new Set(registration.defaultScopes ?? [])].sort();
  const scopeKey = scopes.join(" ");
  if (forceRefresh) {
    deps.storage.sql.exec(
      "DELETE FROM _connection_tokens WHERE name = ? AND scope_key = ? AND revision = ?",
      name, scopeKey, revision,
    );
  } else {
    const cached = deps.storage.sql.exec<{ revision: string; token: string; expires_at: number | null }>(
      "SELECT revision, token, expires_at FROM _connection_tokens WHERE name = ? AND scope_key = ?",
      name, scopeKey,
    ).toArray()[0];
    if (
      cached &&
      cached.revision === revision &&
      cached.expires_at !== null &&
      cached.expires_at > Date.now() + CLIENT_TOKEN_REFRESH_MARGIN_MS
    ) {
      const accessToken = await deps.keys.open(
        "secrets",
        "connection-token/" + name + "/" + scopeKey,
        JSON.parse(cached.token) as SealedValue,
      );
      const live = readConnectionRow(deps.storage.sql, name)?.connection;
      if (live && !live.suspended && live.revision === revision) return accessToken;
    }
  }

  const inflightKey = `${name}\0${scopeKey}\0${revision}\0${forceRefresh ? "refresh" : "get"}`;
  let pending = deps.tokenRefresh.get(inflightKey);
  if (!pending) {
    pending = (async () => {
      const config = resolveOAuthConfig(registration);
      const { tokens } = await requestTokens(
        {
          ...config,
          apiId: name,
          principal: "client_credentials",
          binding: revision,
          clientId: registration.clientId,
          clientSecret,
          pkce: false,
        },
        {
          grant_type: "client_credentials",
          ...(scopes.length ? { scope: scopes.join(config.scopeSeparator) } : {}),
        },
        scopes,
      );
      const expiresAt =
        tokens.expiresAt !== null && Number.isFinite(tokens.expiresAt)
          ? tokens.expiresAt
          : Date.now() + CLIENT_TOKEN_DEFAULT_TTL_MS;
      const sealed = await deps.keys.seal("secrets", "connection-token/" + name + "/" + scopeKey, tokens.accessToken);
      deps.storage.transactionSync(() => {
        const live = readConnectionRow(deps.storage.sql, name)?.connection;
        if (!live || live.suspended || live.revision !== revision) return;
        deps.storage.sql.exec(
          "INSERT OR REPLACE INTO _connection_tokens VALUES (?, ?, ?, ?, ?)",
          name, scopeKey, revision, JSON.stringify(sealed), expiresAt,
        );
      });
      return tokens.accessToken;
    })().finally(() => deps.tokenRefresh.delete(inflightKey));
    deps.tokenRefresh.set(inflightKey, pending);
  }
  return pending;
}

async function fetchAwsCredentials(
  deps: CredentialStoreDeps,
  name: string,
  registration: Extract<Registration, { kind: "aws_oidc" }>,
  instance: string,
  revision: string,
  issuerOverride?: string,
): Promise<AwsTemporaryCredentials> {
  if (!deps.awsOidc) {
    throw new FlamingoError("INTERNAL_ERROR", "Workload identity is not configured on this deployment.");
  }
  const cached = deps.storage.sql.exec<{ revision: string; token: string; expires_at: number | null }>(
    "SELECT revision, token, expires_at FROM _connection_tokens WHERE name = ? AND scope_key = ?",
    name, AWS_STS_SCOPE_KEY,
  ).toArray()[0];
  if (
    cached &&
    cached.revision === revision &&
    cached.expires_at !== null &&
    cached.expires_at > Date.now() + AWS_STS_REFRESH_MARGIN_MS
  ) {
    const creds = JSON.parse(
      await deps.keys.open(
        "secrets",
        "connection-token/" + name + "/" + AWS_STS_SCOPE_KEY,
        JSON.parse(cached.token) as SealedValue,
      ),
    ) as AwsTemporaryCredentials;
    const live = readConnectionRow(deps.storage.sql, name)?.connection;
    if (live && !live.suspended && live.revision === revision) return creds;
  }

  const inflightKey = `${name}\0${instance}\0${revision}`;
  let pending = deps.awsRefresh.get(inflightKey);
  if (!pending) {
    const awsOidc = deps.awsOidc;
    pending = (async () => {
      const issuer = (issuerOverride ?? awsOidc.issuer() ?? "").trim().replace(/\/+$/, "");
      if (!issuer) {
        throw new FlamingoError("INTERNAL_ERROR", "Workload identity issuer origin is not configured.", {
          hint: "Configure PUBLIC_ORIGIN on the Flamingo Worker so AWS OIDC tokens have a canonical HTTPS issuer.",
        });
      }
      const subject = workloadConnectionSubject(awsOidc.orgId, instance);
      const webIdentityToken = await awsOidc.mintToken({
        issuer,
        subject,
        audience: registration.audience,
      });
      const creds = await assumeRoleWithWebIdentity({
        roleArn: registration.roleArn,
        region: registration.region,
        webIdentityToken,
        roleSessionName: buildAwsRoleSessionName(name),
        durationSeconds: registration.durationSeconds,
      });
      const sealed = await deps.keys.seal(
        "secrets",
        "connection-token/" + name + "/" + AWS_STS_SCOPE_KEY,
        JSON.stringify(creds),
      );
      deps.storage.transactionSync(() => {
        const live = readConnectionRow(deps.storage.sql, name)?.connection;
        if (!live || live.suspended || live.revision !== revision) return;
        deps.storage.sql.exec(
          "INSERT OR REPLACE INTO _connection_tokens VALUES (?, ?, ?, ?, ?)",
          name, AWS_STS_SCOPE_KEY, revision, JSON.stringify(sealed), creds.expiresAtMs,
        );
      });
      return creds;
    })().finally(() => deps.awsRefresh.delete(inflightKey));
    deps.awsRefresh.set(inflightKey, pending);
  }
  return pending;
}

export async function discoveryCredential(
  deps: CredentialStoreDeps,
  auth: AuthContext,
  name: string,
  issuerOverride?: string,
): Promise<DiscoveryCredentialResult> {
  const uid = managementUser(auth);
  const current = readConnectionRow(deps.storage.sql, name);
  if (!current) denied("Set up this organization connection in Settings first.");
  const isAdmin = Boolean(auth.member?.roles.includes("admin"));
  if (!isAdmin && !current.connection.maintainers.includes(uid)) {
    denied("Only an organization admin or connection maintainer can browse resources for this connection.");
  }
  const { connection, sealed, instance } = current;
  if (connection.suspended) denied("Resume this connection before browsing resources.");
  if (isAwsOidc(connection.registration)) {
    if (!instance) denied("This AWS OIDC connection is missing its instance identity.");
    const credentials = await fetchAwsCredentials(
      deps,
      name,
      connection.registration,
      instance,
      connection.revision,
      issuerOverride,
    );
    return { kind: "aws_oidc", registration: connection.registration, credentials };
  }
  const secret = await deps.keys.open("secrets", "connection/" + name, sealed);
  if (readConnectionRow(deps.storage.sql, name)?.connection.revision !== connection.revision) denied();
  if (isClientCredentials(connection.registration)) {
    const token = await fetchClientToken(
      deps,
      name,
      connection.registration,
      connection.revision,
      secret,
      [],
      false,
    );
    return { kind: "bearer", registration: connection.registration, token };
  }
  return { kind: "secret", registration: connection.registration, secret };
}

export async function testCredential(
  deps: CredentialStoreDeps,
  auth: AuthContext,
  name: string,
  revision?: string,
) {
  const uid = managementUser(auth);
  const current = readConnectionRow(deps.storage.sql, name);
  if (!current?.connection.maintainers.includes(uid)) denied("Only a named maintainer may test this connection.");
  const { connection, sealed, instance } = current;
  if (connection.suspended) denied("Resume this connection before testing it.");
  if (revision && revision !== connection.revision) denied("Connection changed. Reload the manager.");
  const secret = await deps.keys.open("secrets", "connection/" + name, sealed);
  if (readConnectionRow(deps.storage.sql, name)?.connection.revision !== connection.revision) denied();
  return { registration: connection.registration, revision: connection.revision, instance, secret };
}

export async function openConsumerCredential(
  deps: CredentialStoreDeps,
  consumer: Consumer,
  auth: AuthContext,
  key: string,
  revision: string,
) {
  const current = resolveConsumer(deps.storage.sql, consumer, auth);
  if (!current || current.key !== key || current.revision !== revision) denied();
  const secret = await deps.keys.open("secrets", "connection/" + current.name, readConnectionRow(deps.storage.sql, current.name)!.sealed);
  if (resolveConsumer(deps.storage.sql, consumer, auth)?.revision !== revision) denied();
  return secret;
}

export async function getClientToken(
  deps: CredentialStoreDeps,
  consumer: Consumer,
  auth: AuthContext,
  key: string,
  revision: string,
  scopes: readonly string[],
  forceRefresh = false,
) {
  const current = resolveConsumer(deps.storage.sql, consumer, auth);
  if (!current || current.key !== key || current.revision !== revision || !isClientCredentials(current.registration)) {
    denied();
  }
  const clientSecret = await deps.keys.open("secrets", "connection/" + current.name, readConnectionRow(deps.storage.sql, current.name)!.sealed);
  if (resolveConsumer(deps.storage.sql, consumer, auth)?.revision !== revision) denied();
  const token = await fetchClientToken(
    deps,
    current.name,
    current.registration,
    revision,
    clientSecret,
    scopes,
    forceRefresh,
  );
  if (resolveConsumer(deps.storage.sql, consumer, auth)?.revision !== revision) denied();
  return token;
}

export async function testClientToken(
  deps: CredentialStoreDeps,
  auth: AuthContext,
  name: string,
  revision?: string,
  forceRefresh = false,
) {
  const plan = await testCredential(deps, auth, name, revision);
  if (!isClientCredentials(plan.registration)) denied("This connection does not use client_credentials OAuth.");
  const accessToken = await fetchClientToken(
    deps,
    name,
    plan.registration,
    plan.revision,
    plan.secret,
    [],
    forceRefresh,
  );
  return { registration: plan.registration, revision: plan.revision, accessToken };
}

export async function getAwsCredentials(
  deps: CredentialStoreDeps,
  consumer: Consumer,
  auth: AuthContext,
  key: string,
  revision: string,
  issuerOverride?: string,
): Promise<AwsTemporaryCredentials> {
  const current = resolveConsumer(deps.storage.sql, consumer, auth);
  if (!current || current.key !== key || current.revision !== revision || !isAwsOidc(current.registration) || !current.instance) {
    denied();
  }
  const creds = await fetchAwsCredentials(
    deps,
    current.name,
    current.registration,
    current.instance,
    revision,
    issuerOverride,
  );
  if (resolveConsumer(deps.storage.sql, consumer, auth)?.revision !== revision) denied();
  return creds;
}

export async function testAwsCredentials(
  deps: CredentialStoreDeps,
  auth: AuthContext,
  name: string,
  revision?: string,
  issuerOverride?: string,
) {
  const uid = managementUser(auth);
  const current = readConnectionRow(deps.storage.sql, name);
  if (!current?.connection.maintainers.includes(uid)) denied("Only a named maintainer may test this connection.");
  const { connection, instance } = current;
  if (connection.suspended) denied("Resume this connection before testing it.");
  if (revision && revision !== connection.revision) denied("Connection changed. Reload the manager.");
  if (!isAwsOidc(connection.registration) || !instance) {
    denied("This connection does not use AWS OIDC.");
  }
  const credentials = await fetchAwsCredentials(
    deps,
    name,
    connection.registration,
    instance,
    connection.revision,
    issuerOverride,
  );
  if (readConnectionRow(deps.storage.sql, name)?.connection.revision !== connection.revision) denied();
  return { registration: connection.registration, revision: connection.revision, instance, credentials };
}
