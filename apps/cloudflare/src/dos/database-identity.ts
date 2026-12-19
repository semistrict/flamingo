import {
  FlamingoError,
  type AuthContext,
  type IdentityValue,
  type RecordEnvelope,
} from "@flamingo/protocol";
import {
  mintSealedIdentity,
  refreshIdentityParticipants,
  verifySealedIdentity,
  type SealedIdentityPayload,
} from "@flamingo/core";
import type { DatabaseKeyMaterial } from "./database-key-material.ts";
import type { DatabaseSessionsStore } from "./database-sessions.ts";

export interface DatabaseIdentityMeta {
  orgId: string;
  databaseId: string;
}

export interface DatabaseIdentityDependencies {
  /** Key material sub-store for identity seal/signing keys and session private keys. */
  keyMaterial: Pick<DatabaseKeyMaterial, "identityKeys" | "signingPublicKeySync" | "sessionPrivateKey">;
  /** Sessions sub-store for session signing rows, public keys, and live participant lookup. */
  sessions: Pick<DatabaseSessionsStore, "getSessionPublicKeySync" | "getSessionSigningRowSync" | "getSessionSync">;
  /** Narrow DatabaseDO metadata and org authorization callbacks. */
  getMetaOrThrow(): DatabaseIdentityMeta;
  assertOrg(auth: AuthContext): DatabaseIdentityMeta;
}

/**
 * Cryptographic `$identity` sealing, verification, and live AgentSession participant hydration
 * sub-store for `DatabaseDO`.
 */
export class DatabaseIdentityStore {
  constructor(private readonly deps: DatabaseIdentityDependencies) {}

  private resolveIdentityPublicKeySync(keyId: string): JsonWebKey | null {
    const meta = this.deps.getMetaOrThrow();
    if (keyId === meta.databaseId) {
      return this.deps.keyMaterial.signingPublicKeySync();
    }
    return this.deps.sessions.getSessionPublicKeySync(keyId);
  }

  async mintIdentityForCaller(
    meta: DatabaseIdentityMeta,
    auth: AuthContext,
    recordPath: string,
    fieldPath: string,
    requireActiveSession: boolean,
  ): Promise<IdentityValue> {
    const { sealKeyJwk, dbPrivJwk } = await this.deps.keyMaterial.identityKeys();

    if (auth.session) {
      const sesRow = this.deps.sessions.getSessionSigningRowSync(auth.session.id);
      if (!sesRow || sesRow.status === "closed") {
        throw new FlamingoError(
          "SESSION_FORBIDDEN",
          `AgentSession '${auth.session.id}' is closed or does not exist.`,
        );
      }
      return mintSealedIdentity({
        orgId: meta.orgId,
        databaseId: meta.databaseId,
        recordPath,
        fieldPath,
        sessionId: sesRow.id,
        agentId: sesRow.agentId,
        actorId: auth.uid,
        actorType: auth.principalType,
        ...(auth.roleSimulation ? { simulatedBy: auth.roleSimulation.authorizedByUid } : {}),
        participants: sesRow.participants,
        keyId: sesRow.id,
        signingPrivateKeyJwk: await this.deps.keyMaterial.sessionPrivateKey(sesRow.id, sesRow),
        sealKeyJwk,
      });
    }

    if (requireActiveSession) {
      throw new FlamingoError(
        "SESSION_FORBIDDEN",
        `Writing a cryptographic $identity field ('${fieldPath}') requires an active AgentSession.`,
        {
          hint: "Pass sessionId / X-Flamingo-Session for an active AgentSession before writing { \"$identity\": true }.",
        },
      );
    }

    // Non-session provenance fallback for automatic `createdBy`/`updatedBy`
    return mintSealedIdentity({
      orgId: meta.orgId,
      databaseId: meta.databaseId,
      recordPath,
      fieldPath,
      sessionId: null,
      agentId: auth.agent?.id ?? null,
      actorId: auth.uid,
      actorType: auth.principalType,
      ...(auth.roleSimulation ? { simulatedBy: auth.roleSimulation.authorizedByUid } : {}),
      participants: auth.principalType === "user" && auth.uid ? [auth.uid] : [],
      keyId: meta.databaseId,
      signingPrivateKeyJwk: dbPrivJwk,
      sealKeyJwk,
    });
  }

  async verifyIdentityCandidate(
    meta: DatabaseIdentityMeta,
    identity: IdentityValue,
    recordPath: string,
    fieldPath: string,
  ): Promise<{ valid: boolean; reason?: string; payload?: SealedIdentityPayload }> {
    const { sealKeyJwk } = await this.deps.keyMaterial.identityKeys();
    const res = await verifySealedIdentity({
      identity,
      orgId: meta.orgId,
      databaseId: meta.databaseId,
      recordPath,
      fieldPath,
      sealKeyJwk,
      resolvePublicKey: (keyId) => this.resolveIdentityPublicKeySync(keyId),
    });
    if (!res.valid) return { valid: false, reason: res.reason };
    return { valid: true, payload: res.payload };
  }

  async verifyIdentity(
    auth: AuthContext,
    identity: IdentityValue,
    expected?: { path?: string; field?: string },
  ): Promise<{ valid: boolean; reason?: string; payload?: SealedIdentityPayload }> {
    const meta = this.deps.assertOrg(auth);
    const recordPath = expected?.path ?? "";
    const fieldPath = expected?.field ?? "";
    if (!recordPath || !fieldPath) {
      throw new FlamingoError(
        "INVALID_QUERY",
        "verifyIdentity requires expected.path and expected.field to verify AAD record/field binding.",
      );
    }
    const res = await this.verifyIdentityCandidate(meta, identity, recordPath, fieldPath);
    if (!res.valid) {
      return { valid: false, reason: res.reason };
    }
    return {
      valid: true,
      payload: res.payload,
    };
  }

  hydrateLiveParticipants(record: RecordEnvelope): RecordEnvelope {
    const resolveParticipants = (sessionId: string): string[] | null => {
      const ses = this.deps.sessions.getSessionSync(sessionId);
      return ses ? ses.participants : null;
    };
    const hydrateId = (idVal: IdentityValue | null): IdentityValue | null => {
      if (!idVal || !idVal.sessionId) return idVal;
      const live = resolveParticipants(idVal.sessionId);
      return live ? { ...idVal, participants: live } : idVal;
    };
    return {
      ...record,
      createdBy: hydrateId(record.createdBy),
      updatedBy: hydrateId(record.updatedBy),
      data: refreshIdentityParticipants(record.data, resolveParticipants),
    };
  }
}
