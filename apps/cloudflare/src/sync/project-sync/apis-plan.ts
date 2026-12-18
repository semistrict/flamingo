import type { SyncCommitOptions } from "@flamingo/core/ssh";
import {
  FlamingoError,
  isSecretEnvRef,
  isSecretRef,
  isSecretWrite,
  PageApiSchema,
  parseJsonc,
  ProjectApiSpecSchema,
  type CustomResourceType,
  type DatabaseProjectManifest,
  type PageApi,
  type ProjectApiSpec,
} from "@flamingo/protocol";
import { decodeUtf8, stableJson, type LiveApiRecord } from "./helpers.ts";

export interface ApisSyncPlan {
  apisToInstall: Array<{ id: string; api: PageApi }>;
  apisToRemove: string[];
  summary: string | null;
}

export function redactApiSecretsForDisk(api: LiveApiRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (api.name !== undefined) out.name = api.name;
  if (api.description !== undefined) out.description = api.description;
  out.hosts = api.hosts;
  if (api.paths && !(api.paths.length === 1 && api.paths[0] === "/")) out.paths = api.paths;
  if (api.methods && api.methods.length < 6) out.methods = api.methods;

  const auth = api.auth;
  if (auth.type === "none") {
    out.auth = { type: "none" };
  } else if (auth.type === "headers") {
    const redactMap = (m: unknown): Record<string, unknown> => {
      if (!m || typeof m !== "object") return {};
      return Object.fromEntries(
        Object.entries(m as Record<string, unknown>).map(([k, v]) => [k, isSecretRef(v) ? null : v]),
      );
    };
    const headers = redactMap(auth.headers);
    const query = redactMap(auth.query);
    out.auth = {
      type: "headers",
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(Object.keys(query).length > 0 ? { query } : {}),
    };
  } else if (auth.type === "oauth2") {
    const copy: Record<string, unknown> = { ...auth };
    if (isSecretRef(copy.clientSecret)) copy.clientSecret = null;
    out.auth = copy;
  } else {
    out.auth = auth;
  }
  if (api.gatekeeperBinding !== undefined) out.gatekeeperBinding = api.gatekeeperBinding;
  if (api.resourceTypes !== undefined) out.resourceTypes = api.resourceTypes;
  return out;
}

function resolveApiCredentialField(
  localValue: unknown,
  existingValue: unknown,
  fieldPath: string,
  notes: { hasSecretWrite: boolean },
): unknown {
  if (localValue === null || localValue === undefined) {
    return isSecretRef(existingValue) ? existingValue : null;
  }
  if (isSecretEnvRef(localValue)) {
    if (isSecretRef(existingValue)) return existingValue;
    throw new FlamingoError(
      "INVALID_QUERY",
      `API field '${fieldPath}' uses $secretEnv ('${localValue.$secretEnv}'), which is only available to local CLI sync.`,
      {
        hint: "Set the field to null in the JSONC file and populate the secret via MCP apis_manage({ action: 'request_secret' }).",
      },
    );
  }
  if (isSecretWrite(localValue)) {
    notes.hasSecretWrite = true;
    return localValue;
  }
  if (isSecretRef(localValue)) {
    if (isSecretRef(existingValue)) return existingValue;
    throw new FlamingoError(
      "INVALID_QUERY",
      `Field '${fieldPath}' references an existing secret, but none is stored on the database.`,
    );
  }
  return localValue;
}

function resolveApiForInstall(
  id: string,
  spec: ProjectApiSpec,
  existing: LiveApiRecord | undefined,
): { api: PageApi; hasSecretWrite: boolean } {
  const notes = { hasSecretWrite: false };
  const existingAuth = (existing?.auth ?? {}) as Record<string, unknown>;

  let resolvedAuth: unknown;
  if (spec.auth.type === "none" || spec.auth.type === "connection") {
    resolvedAuth = spec.auth;
  } else if (spec.auth.type === "headers") {
    const existingHeaders = (existingAuth.type === "headers" && typeof existingAuth.headers === "object" && existingAuth.headers
      ? existingAuth.headers
      : {}) as Record<string, unknown>;
    const existingQuery = (existingAuth.type === "headers" && typeof existingAuth.query === "object" && existingAuth.query
      ? existingAuth.query
      : {}) as Record<string, unknown>;

    const headers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec.auth.headers)) {
      headers[k] = resolveApiCredentialField(v, existingHeaders[k], `${id}.auth.headers.${k}`, notes);
    }
    const query: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec.auth.query)) {
      query[k] = resolveApiCredentialField(v, existingQuery[k], `${id}.auth.query.${k}`, notes);
    }
    resolvedAuth = { type: "headers", headers, query };
  } else {
    const existingSecret = existingAuth.type === "oauth2" ? existingAuth.clientSecret : undefined;
    const clientSecret = resolveApiCredentialField(
      spec.auth.clientSecret,
      existingSecret,
      `${id}.auth.clientSecret`,
      notes,
    );
    resolvedAuth = { ...spec.auth, clientSecret };
  }

  const api = PageApiSchema.parse({
    ...(spec.name !== undefined ? { name: spec.name } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    hosts: spec.hosts,
    paths: spec.paths,
    methods: spec.methods,
    auth: resolvedAuth,
    ...(spec.gatekeeperBinding !== undefined ? { gatekeeperBinding: spec.gatekeeperBinding } : {}),
    ...(spec.resourceTypes !== undefined ? { resourceTypes: spec.resourceTypes } : {}),
  });
  return { api, hasSecretWrite: notes.hasSecretWrite };
}

function normalizeApiForComparison(api: {
  name?: string;
  description?: string;
  hosts: string[];
  paths?: string[];
  methods?: string[];
  auth: Record<string, unknown>;
  gatekeeperBinding?: string;
  resourceTypes?: CustomResourceType[];
}): unknown {
  const stripSecretMeta = (v: unknown): unknown => {
    if (isSecretRef(v)) return { $secret: true };
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, stripSecretMeta(val)]));
    }
    return v;
  };
  return {
    name: api.name ?? null,
    description: api.description ?? null,
    hosts: [...api.hosts],
    paths: api.paths ?? ["/"],
    methods: api.methods ?? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
    auth: stripSecretMeta(api.auth),
    gatekeeperBinding: api.gatekeeperBinding ?? null,
    resourceTypes: api.resourceTypes ?? null,
  };
}

export function planApisSync(
  opts: SyncCommitOptions,
  manifest: DatabaseProjectManifest | null,
  apisDirRel: string,
  liveApis: readonly LiveApiRecord[],
): ApisSyncPlan {
  const apisToInstall: Array<{ id: string; api: PageApi }> = [];
  const apisToRemove: string[] = [];

  const desiredApis: Record<string, ProjectApiSpec> = {};
  if (manifest && typeof manifest.apis === "object" && manifest.apis !== null) {
    Object.assign(desiredApis, manifest.apis);
  } else {
    const prefix = `${apisDirRel}/`;
    for (const [path, file] of opts.files) {
      if (!path.startsWith(prefix)) continue;
      const name = path.slice(prefix.length);
      if (name.includes("/") || name.startsWith(".")) continue;
      const lower = name.toLowerCase();
      const ext = lower.endsWith(".jsonc") ? ".jsonc" : lower.endsWith(".json") ? ".json" : "";
      if (!ext) continue;
      const id = name.slice(0, -ext.length);
      if (!id) continue;
      const raw = parseJsonc(decodeUtf8(file.bytes), path);
      const checked = ProjectApiSpecSchema.safeParse(raw);
      if (!checked.success) {
        const issues = checked.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
        throw new FlamingoError("INVALID_QUERY", `Invalid API spec '${path}': ${issues}`);
      }
      desiredApis[id] = checked.data;
    }
  }

  const liveById = new Map<string, LiveApiRecord>(liveApis.map((a) => [a.id, a]));
  for (const [id, spec] of Object.entries(desiredApis).sort(([a], [b]) => a.localeCompare(b))) {
    const existing = liveById.get(id);
    const resolved = resolveApiForInstall(id, spec, existing);
    const unchanged =
      !resolved.hasSecretWrite &&
      existing !== undefined &&
      stableJson(normalizeApiForComparison(resolved.api as unknown as LiveApiRecord)) ===
        stableJson(normalizeApiForComparison(existing));
    if (!unchanged) {
      apisToInstall.push({ id, api: resolved.api });
    }
  }

  for (const liveId of [...liveById.keys()].sort()) {
    const wasExplicitlyDeleted =
      opts.deletedPaths.has(`${apisDirRel}/${liveId}.jsonc`) ||
      opts.deletedPaths.has(`${apisDirRel}/${liveId}.json`);
    if (!(liveId in desiredApis) && (opts.prune || wasExplicitlyDeleted)) {
      apisToRemove.push(liveId);
    }
  }

  const summary =
    apisToInstall.length > 0 || apisToRemove.length > 0
      ? `apis: ${apisToInstall.length} updated, ${apisToRemove.length} removed`
      : null;

  return { apisToInstall, apisToRemove, summary };
}
