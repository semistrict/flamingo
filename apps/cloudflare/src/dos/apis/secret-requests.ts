import {
  createId,
  FlamingoError,
  type AuthContext,
} from "@flamingo/protocol";
import { getAtFieldPath } from "@flamingo/core";
import {
  API_VIRTUAL_COLLECTION,
  apiBinding,
  apiSecretFieldPaths,
  type InstalledApi,
} from "../page-apis.ts";
import type { DatabaseApisRuntimeDependencies, SecretRequestInfo } from "./types.ts";

const SECRET_REQUEST_TTL_MS = 60 * 60 * 1000;

function parseApiIdFromPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^\/+/, "");
  const prefix = `${API_VIRTUAL_COLLECTION}/`;
  if (trimmed.startsWith(prefix)) {
    const rest = trimmed.slice(prefix.length);
    if (rest && !rest.includes("/")) return rest;
  } else if (trimmed && !trimmed.includes("/")) {
    return trimmed;
  }
  throw new FlamingoError(
    "INVALID_QUERY",
    `Secrets can only be requested for installed APIs (expected '${API_VIRTUAL_COLLECTION}/<apiId>', got '${rawPath}').`,
    { hint: "Deploy the API manifest in apis/<id>.jsonc via Git, then pass its path 'flamingo:apis/<id>'." },
  );
}

function assertValidSecretField(installed: InstalledApi, field: string): void {
  if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+|\[\d+\])*$/.test(field)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid field path '${field}' (use e.g. auth.clientSecret).`);
  }
  getAtFieldPath({}, field); // rejects segments such as __proto__
  const allowed = apiSecretFieldPaths(installed.api);
  if (!allowed.has(field)) {
    const hint =
      allowed.size > 0
        ? `Allowed secret fields for API '${installed.id}': ${[...allowed].join(", ")}.`
        : `API '${installed.id}' has no configurable secret fields.`;
    throw new FlamingoError(
      "INVALID_QUERY",
      `Field '${field}' is not a configurable secret field on outside API '${installed.id}'.`,
      { details: { apiId: installed.id, field, allowedFields: [...allowed] }, hint },
    );
  }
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
      label: string | null;
      expires_at: number;
      fulfilled_at: number | null;
    }>("SELECT id, record_path, field_path, label, expires_at, fulfilled_at FROM _secret_requests WHERE id = ?", id)
    .toArray()[0];
  if (!row) throw new FlamingoError("NOT_FOUND", `Secret request '${id}' not found.`);
  return {
    id: row.id,
    path: row.record_path,
    field: row.field_path,
    label: row.label,
    expiresAt: Number(row.expires_at),
    fulfilledAt: row.fulfilled_at === null ? null : Number(row.fulfilled_at),
  };
}

/**
 * Ask a person to type a `$secret` value for an installed API through a one-time page, so the
 * value never passes through an agent or Git. Owners only; the API must exist in `_site_apis`.
 */
export async function createSecretRequest(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  input: { path: string; field: string; label?: string },
): Promise<SecretRequestInfo> {
  deps.assertOrg(auth);
  const hydrated = deps.rolesStore.assertOwner(auth, "request secrets");
  const apiId = parseApiIdFromPath(input.path);
  const installed = deps.pageApis.getSync(apiId);
  assertValidSecretField(installed, input.field);
  const id = createId("secretRequest");
  const now = Date.now();
  const expiresAt = now + SECRET_REQUEST_TTL_MS;
  deps.sql.exec(
    `INSERT INTO _secret_requests (id, record_path, field_path, label, requested_by, created_at, expires_at, fulfilled_at, binding)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    id,
    installed.path,
    input.field,
    input.label ?? null,
    hydrated.uid,
    now,
    expiresAt,
    apiBinding(installed.api),
  );
  return {
    id,
    path: installed.path,
    field: input.field,
    label: input.label ?? null,
    expiresAt,
    fulfilledAt: null,
  };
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
  const apiId = parseApiIdFromPath(request.path);
  const installed = deps.pageApis.getSync(apiId);
  const binding = secretRequestBindingRowSync(deps, id);
  if (apiBinding(installed.api) !== binding) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `'${request.path}' changed since this link was issued (replaced, or new hosts / OAuth client); ask the agent for a new link.`,
    );
  }
  assertValidSecretField(installed, request.field);
  // Seal before the transaction (no async I/O inside transactionSync).
  const [sealed] = await deps.secretStore.seal(installed.path, [
    { fieldPath: request.field, plaintext: value },
  ]);
  const fulfilledAt = Date.now();
  const nowIso = new Date(fulfilledAt).toISOString();

  deps.transactionSync(() => {
    const current = deps.pageApis.getSync(apiId);
    if (apiBinding(current.api) !== binding) {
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
    deps.secretStore.setFieldSync(current.path, sealed!, nowIso);
  });

  return { ...request, fulfilledAt };
}

/**
 * Directly seal and store a runtime secret field on an installed API (owner-only; used by
 * programmatic runtime secret injection and integration tests).
 */
export async function setApiSecret(
  deps: DatabaseApisRuntimeDependencies,
  auth: AuthContext,
  apiId: string,
  field: string,
  value: string,
): Promise<{ path: string; field: string; hint: string }> {
  deps.assertOrg(auth);
  deps.rolesStore.assertOwner(auth, "set secrets");
  const installed = deps.pageApis.getSync(apiId);
  assertValidSecretField(installed, field);
  const expectedBinding = apiBinding(installed.api);
  const [sealed] = await deps.secretStore.seal(installed.path, [{ fieldPath: field, plaintext: value }]);
  const nowIso = new Date().toISOString();
  deps.transactionSync(() => {
    const current = deps.pageApis.getSync(apiId);
    if (apiBinding(current.api) !== expectedBinding) {
      throw new FlamingoError(
        "VERSION_CONFLICT",
        `API '${apiId}' changed while setting its secret; retry.`,
      );
    }
    deps.secretStore.setFieldSync(current.path, sealed!, nowIso);
  });
  return { path: installed.path, field, hint: sealed!.hint };
}
