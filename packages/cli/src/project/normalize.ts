import { parseRules, printRules } from "@flamingo/core";
import {
  FlamingoError,
  isSecretEnvRef,
  isSecretRef,
  isSecretWrite,
  PageApiSchema,
  type BindingDefinition,
  type CompositeIndexSpec,
  type CustomResourceType,
  type FullTextFieldsSpec,
  type InstalledBinding,
  type PageApi,
  type ProjectApiSpec,
  type VectorFieldsSpec,
} from "@flamingo/protocol";
import type { LiveApiRecord } from "./types.ts";

export function canonicalizeRules(source: string): string {
  try {
    return printRules(parseRules(source)).trim();
  } catch {
    return source.trim();
  }
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

export function normalizeIndexes(indexes: readonly CompositeIndexSpec[]): CompositeIndexSpec[] {
  return [...indexes]
    .map((idx) => ({
      name: idx.name,
      collection: idx.collection,
      collectionGroup: Boolean(idx.collectionGroup),
      fields: idx.fields.map((f) => ({ field: f.field, dir: f.dir ?? "asc" })),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function normalizeMatchFields<T extends { match: string; fields: string[] }>(specs: readonly T[]): T[] {
  return [...specs]
    .map((s) => ({ ...s, fields: [...s.fields].sort() }))
    .sort((a, b) => a.match.localeCompare(b.match));
}

/** Full-text entries, compared as the database stores them. */
export function normalizeFullTextFields(specs: readonly FullTextFieldsSpec[]): FullTextFieldsSpec[] {
  return normalizeMatchFields(specs.map(({ match, fields }) => ({ match, fields })));
}

export function normalizeVectorFields(specs: readonly VectorFieldsSpec[]): VectorFieldsSpec[] {
  return [...specs]
    .map((s) => ({
      match: s.match,
      fields: Object.fromEntries(
        Object.entries(s.fields)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, { dimensions: v.dimensions, metric: v.metric ?? "cosine" }]),
      ),
    }))
    .sort((a, b) => a.match.localeCompare(b.match));
}

/** Resolve a single API credential field against env vars and any existing stored secret on the live DB. */
function resolveApiCredentialField(
  localValue: unknown,
  existingValue: unknown,
  fieldPath: string,
  env: Record<string, string | undefined>,
  notes: { hasSecretWrite: boolean; preserved: string[]; unset: string[] },
): unknown {
  if (localValue === null || localValue === undefined) {
    if (isSecretRef(existingValue)) {
      notes.preserved.push(fieldPath);
      return existingValue;
    }
    notes.unset.push(fieldPath);
    return null;
  }
  if (isSecretEnvRef(localValue)) {
    const envVal = env[localValue.$secretEnv];
    if (envVal !== undefined && envVal.length > 0) {
      notes.hasSecretWrite = true;
      return { $secret: envVal };
    }
    if (isSecretRef(existingValue)) {
      notes.preserved.push(`${fieldPath} ($secretEnv:${localValue.$secretEnv} unset locally; kept server secret)`);
      return existingValue;
    }
    throw new FlamingoError(
      "INVALID_QUERY",
      `Environment variable '${localValue.$secretEnv}' required by '${fieldPath}' is not set.`,
      { hint: `Export ${localValue.$secretEnv} before syncing, or use null to configure it later with secrets_request.` },
    );
  }
  if (isSecretWrite(localValue)) {
    notes.hasSecretWrite = true;
    return localValue;
  }
  if (isSecretRef(localValue)) {
    if (isSecretRef(existingValue)) {
      notes.preserved.push(fieldPath);
      return existingValue;
    }
    throw new FlamingoError(
      "INVALID_QUERY",
      `Field '${fieldPath}' references an existing secret, but no secret is currently stored on the database.`,
    );
  }
  return localValue;
}

export function resolveApiForInstall(
  id: string,
  spec: ProjectApiSpec,
  existing: LiveApiRecord | undefined,
  env: Record<string, string | undefined>,
): { api: PageApi; hasSecretWrite: boolean; preservedSecrets: string[]; unsetSecrets: string[] } {
  const notes = { hasSecretWrite: false, preserved: [] as string[], unset: [] as string[] };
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
      headers[k] = resolveApiCredentialField(v, existingHeaders[k], `${id}.auth.headers.${k}`, env, notes);
    }
    const query: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(spec.auth.query)) {
      query[k] = resolveApiCredentialField(v, existingQuery[k], `${id}.auth.query.${k}`, env, notes);
    }
    resolvedAuth = { type: "headers", headers, query };
  } else {
    const existingSecret = existingAuth.type === "oauth2" ? existingAuth.clientSecret : undefined;
    const clientSecret = resolveApiCredentialField(
      spec.auth.clientSecret,
      existingSecret,
      `${id}.auth.clientSecret`,
      env,
      notes,
    );
    resolvedAuth = {
      ...spec.auth,
      clientSecret,
    };
  }

  const candidate = {
    ...(spec.name !== undefined ? { name: spec.name } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    hosts: spec.hosts,
    paths: spec.paths,
    methods: spec.methods,
    auth: resolvedAuth,
    ...(spec.gatekeeperBinding !== undefined ? { gatekeeperBinding: spec.gatekeeperBinding } : {}),
    ...(spec.resourceTypes !== undefined ? { resourceTypes: spec.resourceTypes } : {}),
  };
  const api = PageApiSchema.parse(candidate);
  return {
    api,
    hasSecretWrite: notes.hasSecretWrite,
    preservedSecrets: notes.preserved,
    unsetSecrets: notes.unset,
  };
}

export function normalizeApiForComparison(api: {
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

/** Whether an installed binding already matches `desired`. */
export function sameBinding(desired: BindingDefinition, live: InstalledBinding): boolean {
  return desired.description === live.description && desired.source === live.source;
}
