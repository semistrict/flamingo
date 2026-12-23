import {
  createId,
  formatApiKey,
  generateSecret,
  type PrincipalType,
} from "@flamingo/protocol";
import {
  generateEd25519Keypair,
  sha256Hex,
  timingSafeEqualStrings,
} from "@flamingo/core";
import type {
  AgentSummary,
  IssueApiKeyInput,
  OrgOAuthDependencies,
  RegisterAgentInput,
  RegisterAgentResult,
  VerifiedCredential,
} from "./types.ts";

export function listAgentSummariesSync(deps: OrgOAuthDependencies): AgentSummary[] {
  return deps.sql
    .exec<{
      id: string;
      name: string;
      kind: string;
      scopes_json: string;
      public_key_jwk: string | null;
    }>("SELECT id, name, kind, scopes_json, public_key_jwk FROM _agents ORDER BY created_at ASC")
    .toArray()
    .map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind as "coding" | "runtime",
      scopes: JSON.parse(a.scopes_json) as string[],
      ...(a.public_key_jwk
        ? { publicKeyJwk: JSON.parse(a.public_key_jwk) as Record<string, unknown> }
        : {}),
    }));
}

export async function registerAgent(
  deps: OrgOAuthDependencies,
  input: RegisterAgentInput,
): Promise<RegisterAgentResult> {
  const orgId = deps.getOrgId();
  const agentId = createId("agent");
  const clientSecret = generateSecret(24);
  const [secretHash, keypair] = await Promise.all([
    sha256Hex(clientSecret),
    generateEd25519Keypair(),
  ]);
  const now = new Date().toISOString();

  deps.transactionSync(() => {
    deps.sql.exec(
      `INSERT INTO _agents (id, name, kind, scopes_json, client_secret_hash, public_key_jwk, private_key_jwk, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      agentId,
      input.name,
      input.kind,
      JSON.stringify(input.scopes),
      secretHash,
      JSON.stringify(keypair.publicKeyJwk),
      JSON.stringify(keypair.privateKeyJwk),
      now,
    );
    deps.recordAuditSync({
      action: "agent.register",
      resourceType: "agent",
      resourceId: agentId,
      resourceName: input.name,
      actor: input.actor ?? deps.fallbackActor(null),
      details: { kind: input.kind, scopes: input.scopes },
      nowIso: now,
    });
  });

  // Register first-class MemberDO for this Agent via Workers RPC
  await deps.upsertAgentMember({
    orgId,
    principalId: agentId,
    principalType: "agent",
    roles: input.roles ?? ["agent"],
    dbGrants: input.dbGrants ?? ["*"],
    opsQuotaLimit: input.opsQuotaLimit ?? null,
  });

  return {
    agentId,
    clientId: agentId,
    clientSecret,
    scopes: input.scopes,
    publicKeyJwk: {
      kty: keypair.publicKeyJwk.kty,
      crv: keypair.publicKeyJwk.crv,
      x: keypair.publicKeyJwk.x,
      ext: keypair.publicKeyJwk.ext,
      key_ops: keypair.publicKeyJwk.key_ops,
    },
  };
}

export async function issueApiKey(
  deps: OrgOAuthDependencies,
  input: IssueApiKeyInput,
): Promise<{ keyId: string; apiKey: string }> {
  const orgId = deps.getOrgId();
  const keyId = createId("key");
  const secret = generateSecret(24);
  const secretHash = await sha256Hex(secret);
  const now = new Date().toISOString();

  deps.transactionSync(() => {
    deps.sql.exec(
      `INSERT INTO _api_keys (key_id, secret_hash, principal_id, principal_type, scopes_json, database_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      keyId,
      secretHash,
      input.principalId,
      input.principalType,
      JSON.stringify(input.scopes),
      input.databaseId ?? null,
      now,
    );
    deps.recordAuditSync({
      action: "api_key.create",
      resourceType: "api_key",
      resourceId: keyId,
      resourceName: keyId,
      actor: input.actor ?? { id: input.principalId, type: input.principalType, source: "system" },
      details: {
        principalId: input.principalId,
        principalType: input.principalType,
        scopes: input.scopes,
        ...(input.databaseId ? { databaseId: input.databaseId } : {}),
      },
      nowIso: now,
    });
  });

  return {
    keyId,
    apiKey: formatApiKey(orgId, keyId, secret),
  };
}

export async function verifyApiKey(
  deps: OrgOAuthDependencies,
  keyId: string,
  secret: string,
): Promise<VerifiedCredential | null> {
  const orgId = deps.getOrgId();
  const row = deps.sql
    .exec<{
      secret_hash: string;
      principal_id: string;
      principal_type: string;
      scopes_json: string;
      database_id: string | null;
      revoked_at: string | null;
    }>("SELECT * FROM _api_keys WHERE key_id = ?", keyId)
    .toArray()[0];

  if (!row || row.revoked_at) return null;
  const candidateHash = await sha256Hex(secret);
  const matches = await timingSafeEqualStrings(row.secret_hash, candidateHash);
  if (!matches) return null;

  let agentKind: "coding" | "runtime" | undefined;
  let agentName: string | undefined;
  if (row.principal_type === "agent") {
    const agt = deps.sql
      .exec<{ kind: string; name: string }>("SELECT kind, name FROM _agents WHERE id = ?", row.principal_id)
      .toArray()[0];
    if (agt) {
      agentKind = agt.kind as "coding" | "runtime";
      agentName = agt.name || undefined;
    }
  }

  return {
    orgId,
    principalId: row.principal_id,
    principalType: row.principal_type as PrincipalType,
    ...(agentName ? { principalName: agentName } : {}),
    scopes: JSON.parse(row.scopes_json) as string[],
    agentKind,
    databaseId: row.database_id ?? undefined,
  };
}
