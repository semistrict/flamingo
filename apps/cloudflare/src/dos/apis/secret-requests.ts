import {
  createId,
  FlamingoError,
  parseDocumentPath,
  RESERVED_APIS_COLLECTION,
  type AuthContext,
  type RecordEnvelope,
} from "@flamingo/protocol";
import { getAtFieldPath, setAtFieldPath } from "@flamingo/core";
import { apiBinding, parsePageApi } from "../page-apis.ts";
import type { DatabaseApisRuntimeDependencies, SecretRequestInfo } from "./types.ts";

const SECRET_REQUEST_TTL_MS = 60 * 60 * 1000;

/** What a secret request is bound to: the document's identity, plus an outside API's destinations. */
function secretRequestBindingSync(record: RecordEnvelope): string {
  const api = record.collection === RESERVED_APIS_COLLECTION ? apiBinding(parsePageApi(record.data)) : "";
  return `${record.createdAt}\u0000${api}`;
}

function secretRequestBindingRowSync(deps: DatabaseApisRuntimeDependencies, id: string): string | null {
  return (
    deps.sql
      .exec<{ binding: string | null }>("SELECT binding FROM _secret_requests WHERE id = ?", id)
      .toArray()[0]?.binding ?? null
  );
}

function secretRequestSync(deps: DatabaseApisRuntimeDependencies, id: string): SecretRequestInfo {
  const row = deps.sql
    .exec<{
      id: string;
      record_path: string;
      field_path: string;
      label: SqlStorageValue;
      expires_at: number;
      fulfilled_at: number | null;
    }>("SELECT id, record_path, field_path, label, expires_at, fulfilled_at FROM _secret_requests WHERE id = ?", id)
    .toArray()[0];
  if (!row) throw new FlamingoError("NOT_FOUND", `Secret request '${id}' not found.`);
  return {
    id: row.id,
    path: row.record_path,
    field: row.field_path,
    label: deps.secretRequestLabel.decodeText(row.id, row.label),
    expiresAt: Number(row.expires_at),
    fulfilledAt: row.fulfilled_at === null ? null : Number(row.fulfilled_at),
  };
}

/**
 * Ask a person to type a `$secret` value into a document field through a one-time page, so the
 * value never passes through an agent. Owners only; the document must exist.
 */
export async function createSecretRequest(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  input: { path: string; field: string; label?: string },
): Promise<SecretRequestInfo> {
  deps.assertOrg(auth);
  const hydrated = deps.rolesStore.assertOwner(auth, "request secrets");
  const docPath = parseDocumentPath(input.path).documentPath;
  const record = deps.getRecordSync(docPath);
  if (!record) {
    throw new FlamingoError(
      "NOT_FOUND",
      `Document '${docPath}' not found; create it before requesting a secret for it.`,
    );
  }
  if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+|\[\d+\])*$/.test(input.field)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid field path '${input.field}' (use e.g. auth.clientSecret).`);
  }
  getAtFieldPath({}, input.field); // rejects segments such as __proto__
  const id = createId("secretRequest");
  const now = Date.now();
  const expiresAt = now + SECRET_REQUEST_TTL_MS;
  deps.sql.exec(
    `INSERT INTO _secret_requests (id, record_path, field_path, label, requested_by, created_at, expires_at, fulfilled_at, binding)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    id,
    docPath,
    input.field,
    deps.secretRequestLabel.encodeText(id, input.label ?? null),
    hydrated.uid,
    now,
    expiresAt,
    secretRequestBindingSync(record),
  );
  return { id, path: docPath, field: input.field, label: input.label ?? null, expiresAt, fulfilledAt: null };
}

export async function getSecretRequest(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  id: string,
): Promise<SecretRequestInfo> {
  deps.assertOrg(auth);
  deps.rolesStore.assertOwner(auth, "view secret requests");
  return secretRequestSync(deps, id);
}

export async function fulfillSecretRequest(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  id: string,
  value: string,
): Promise<SecretRequestInfo> {
  deps.assertOrg(auth);
  deps.rolesStore.assertOwner(auth, "set secrets");
  const request = secretRequestSync(deps, id);
  if (request.fulfilledAt !== null) {
    throw new FlamingoError("INVALID_QUERY", "This secret request has already been used.");
  }
  if (request.expiresAt <= Date.now()) {
    throw new FlamingoError("INVALID_QUERY", "This secret request has expired; ask the agent for a new link.");
  }
  const record = deps.getRecordSync(request.path);
  if (!record) throw new FlamingoError("NOT_FOUND", `Document '${request.path}' no longer exists.`);
  const binding = secretRequestBindingRowSync(deps, id);
  const next = structuredClone(record.data);
  setAtFieldPath(next, request.field, { $secret: value });
  const fulfilledAt = Date.now();
  await deps.updateRecord(auth, request.path, next, {
    ifVersion: record.version,
    // Consume the link in the same transaction that stores the secret, and only for the
    // document (and, for an outside API, the destinations) the link was issued for.
    _inTransaction: (current) => {
      if (secretRequestBindingSync(current) !== binding) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `'${request.path}' changed since this link was issued (replaced, or new hosts / OAuth client); ask the agent for a new link.`,
        );
      }
      const claimed = deps.sql.exec(
        "UPDATE _secret_requests SET fulfilled_at = ? WHERE id = ? AND fulfilled_at IS NULL AND expires_at > ?",
        fulfilledAt,
        id,
        fulfilledAt,
      ).rowsWritten;
      if (claimed !== 1) throw new FlamingoError("INVALID_QUERY", "This secret request has already been used.");
    },
  });
  return { ...request, fulfilledAt };
}
