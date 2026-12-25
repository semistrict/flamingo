import {
  DEFAULT_RULES_SOURCE,
  prepareRulesBundle,
  triggerProblem,
  type PreparedRulesBundle,
} from "@flamingo/core";
import {
  findTreeEntry,
  isFileMode,
  isTreeMode,
  parseCommitObject,
  parseTreeObject,
  type GitObject,
} from "@flamingo/core/git";
import {
  BINDING_NAME_RE,
  BindingScheduleCreateSchema,
  DEFAULT_APIS_DIR,
  DEFAULT_BINDINGS_DIR,
  DEFAULT_RULES_FILENAME,
  FlamingoError,
  isSecretEnvRef,
  isSecretRef,
  isSecretWrite,
  isValidApiId,
  MAX_SCHEDULES_PER_DATABASE,
  MAX_TRIGGERS_PER_DATABASE,
  parseJsonc,
  PROJECT_MANIFEST_FILENAMES,
  RESERVED_ENV_NAMES,
  TriggerSpecSchema,
  type BindingScheduleCreate,
  type SiteApi,
  type TriggerSpec,
} from "@flamingo/protocol";
import type { z } from "zod";
import { isCallableMethod } from "./binding-call.ts";
import type { ValidatedBinding } from "./database-bindings.ts";
import { DEPLOY_REF, MAIN_REF } from "./git-site-serving.ts";
import { API_VIRTUAL_COLLECTION, parsePageApi } from "./page-apis.ts";

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export interface PreparedGitConfig {
  commitOid: string;
  rules: PreparedRulesBundle;
  apis: Array<{ id: string; api: SiteApi }>;
  bindings: ValidatedBinding[];
  /** Non-null only when `flamingo.jsonc` explicitly declares a `schedules` array. */
  schedules: BindingScheduleCreate[] | null;
  /** Triggers live in Git only: none declared means none. */
  triggers: TriggerSpec[];
}

export interface PrepareGitConfigDeps {
  readObject(oid: string): Promise<GitObject | null>;
  validateBindingSource(name: string, data: Record<string, unknown>): Promise<ValidatedBinding>;
}

/**
 * Whether updating `refName` should validate and activate declarative Git config
 * (`flamingo.rules`, `flamingo.jsonc`, `apis/*`, `bindings/*`).
 *
 * `refs/flamingo/deploy` holds only compiled static assets and NEVER activates config.
 */
export function isConfigBranchRef(
  refName: string,
  currentHeadRef: string,
  repoWasEmpty: boolean,
): boolean {
  if (refName === DEPLOY_REF) return false;
  if (refName === MAIN_REF) return true;
  if (currentHeadRef !== DEPLOY_REF && refName === currentHeadRef) return true;
  if (repoWasEmpty && refName.startsWith("refs/heads/")) return true;
  return false;
}

function normalizeRelPath(raw: string, label: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
  if (!cleaned) {
    throw new FlamingoError("INVALID_QUERY", `Invalid empty path for ${label}.`);
  }
  const parts = cleaned.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new FlamingoError("INVALID_QUERY", `Path '${raw}' for ${label} must stay inside the repository root.`);
    }
  }
  return parts.join("/");
}

async function readTextFile(
  readObject: PrepareGitConfigDeps["readObject"],
  rootTreeOid: string,
  relPath: string,
): Promise<string | null> {
  const entry = await findTreeEntry({ readObject }, rootTreeOid, relPath);
  if (!entry || !isFileMode(entry.mode)) return null;
  const blob = await readObject(entry.oid);
  if (!blob || blob.type !== "blob") return null;
  return textDecoder.decode(blob.content);
}

/** A file of `commitOid`'s tree, as text (`null` when the commit has no such file). */
export async function readCommitFile(
  readObject: PrepareGitConfigDeps["readObject"],
  commitOid: string,
  relPath: string,
): Promise<string | null> {
  const commit = await readObject(commitOid);
  if (commit?.type !== "commit") return null;
  const { tree } = parseCommitObject(commit.content);
  return tree ? readTextFile(readObject, tree, relPath) : null;
}

async function listDirectoryFiles(
  readObject: PrepareGitConfigDeps["readObject"],
  rootTreeOid: string,
  dirPath: string,
): Promise<Array<{ name: string; relPath: string; oid: string }> | null> {
  const entry = await findTreeEntry({ readObject }, rootTreeOid, dirPath);
  if (!entry) return null;
  if (!isTreeMode(entry.mode)) {
    throw new FlamingoError("INVALID_QUERY", `Expected '${dirPath}' to be a directory in Git.`);
  }
  const treeObj = await readObject(entry.oid);
  if (!treeObj || treeObj.type !== "tree") return null;
  const files: Array<{ name: string; relPath: string; oid: string }> = [];
  for (const child of parseTreeObject(treeObj.content)) {
    if (isFileMode(child.mode)) {
      files.push({
        name: child.name,
        relPath: `${dirPath}/${child.name}`,
        oid: child.oid,
      });
    }
  }
  files.sort((a, b) => a.name.localeCompare(b.name));
  return files;
}

function sanitizeApiManifestSecrets(node: unknown, sourceLabel: string, fieldPath = ""): unknown {
  if (node === null || node === undefined || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item, idx) => sanitizeApiManifestSecrets(item, sourceLabel, `${fieldPath}[${idx}]`));
  }
  if (isSecretWrite(node)) {
    throw new FlamingoError(
      "INVALID_QUERY",
      `Plaintext $secret value found in ${sourceLabel}${fieldPath ? ` at '${fieldPath}'` : ""}: secrets must not be committed to Git.`,
      {
        details: { source: sourceLabel, ...(fieldPath ? { field: fieldPath } : {}) },
        hint: "Commit null (or { \"$secretEnv\": \"VAR_NAME\" }) in the API manifest and supply the secret at runtime with `flamingo apis request-secret`.",
      },
    );
  }
  if (isSecretRef(node) || isSecretEnvRef(node)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const nextPath = fieldPath ? `${fieldPath}.${k}` : k;
    out[k] = sanitizeApiManifestSecrets(v, sourceLabel, nextPath);
  }
  return out;
}

function validateApiId(id: string, sourceLabel: string): void {
  if (!isValidApiId(id)) {
    throw new FlamingoError("INVALID_QUERY", `Invalid API id '${id}' in ${sourceLabel}.`);
  }
}

function extractLeadingDescription(source: string, fallbackName: string): string {
  const trimmed = source.trimStart();
  if (trimmed.startsWith("/**")) {
    const end = trimmed.indexOf("*/");
    if (end > 3) {
      const cleaned = trimmed
        .slice(3, end)
        .split("\n")
        .map((line) => line.replace(/^\s*\*?\s?/, "").trim())
        .filter((line) => line.length > 0 && !line.startsWith("@"))
        .join(" ")
        .trim();
      if (cleaned) return cleaned.slice(0, 2_000);
    }
  }
  if (trimmed.startsWith("//")) {
    const line = trimmed.split("\n", 1)[0]!.replace(/^\/\/\s*/, "").trim();
    if (line) return line.slice(0, 2_000);
  }
  return `Stored binding ${fallbackName}`;
}

function isBindingSourceFilename(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith(".")) return false;
  if (
    lower.endsWith(".d.ts") ||
    lower.endsWith(".test.ts") ||
    lower.endsWith(".spec.ts") ||
    lower.endsWith(".test.js") ||
    lower.endsWith(".spec.js")
  ) {
    return false;
  }
  return lower.endsWith(".ts") || lower.endsWith(".js");
}

function bindingNameFromFilename(name: string): string {
  const stem = name.replace(/\.(?:ts|js)$/i, "");
  return stem.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
}

/** What calls a binding's method: the schedules or the triggers a manifest declares, checked against its bindings. */
function parseBindingCallers<T extends { name: string; bindingName: string; method: string }>(
  file: string,
  kind: "schedule" | "trigger",
  declared: unknown,
  schema: z.ZodType<T>,
  most: number,
  bindings: readonly ValidatedBinding[],
): T[] {
  if (!Array.isArray(declared)) throw new FlamingoError("INVALID_QUERY", `${file}: '${kind}s' must be an array.`);
  if (declared.length > most) {
    throw new FlamingoError("QUOTA_EXCEEDED", `A database can declare at most ${most} ${kind}s (found ${declared.length}).`);
  }
  const names = new Set<string>();
  return declared.map((input: unknown, i) => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      const { issues } = parsed.error;
      throw new FlamingoError(
        "INVALID_QUERY",
        `Invalid ${kind} at ${kind}s[${i}]: ${issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`,
        { details: { issues } },
      );
    }
    const spec = parsed.data;
    const label = `${kind === "schedule" ? "Schedule" : "Trigger"} '${spec.name}'`;
    if (names.has(spec.name)) throw new FlamingoError("INVALID_QUERY", `Duplicate ${kind} name '${spec.name}' in ${file}.`);
    names.add(spec.name);
    assertBindingMethod(label, spec, bindings);
    return spec;
  });
}

/** The method `label` names is one of a binding declared in the same commit. */
function assertBindingMethod(label: string, { bindingName, method }: { bindingName: string; method: string }, bindings: readonly ValidatedBinding[]): void {
  const binding = bindings.find(({ name }) => name === bindingName);
  if (!binding) {
    throw new FlamingoError("INVALID_QUERY", `${label} references unknown binding '${bindingName}'.`, {
      hint: `Declare binding '${bindingName}' in bindings/ or flamingo.jsonc: what calls it is deployed with it.`,
    });
  }
  if (!isCallableMethod(method) || !binding.methods.includes(method)) {
    throw new FlamingoError("INVALID_QUERY", `${label} references unknown or disallowed method '${method}' on binding '${bindingName}'.`, {
      details: { bindingName, method, availableMethods: binding.methods },
    });
  }
}

/**
 * Inspect and validate all declarative Flamingo configuration in `commitOid` BEFORE advancing
 * `_git_refs`. Throws a `FlamingoError` on any invalid rules, indexes, API manifest, plaintext
 * secret, binding module, or schedule specification so broken pushes are cleanly rejected.
 */
export async function prepareGitConfigFromCommit(
  deps: PrepareGitConfigDeps,
  commitOid: string,
): Promise<PreparedGitConfig> {
  const commitObj = await deps.readObject(commitOid);
  if (!commitObj || commitObj.type !== "commit") {
    throw new FlamingoError("INVALID_QUERY", `Git object '${commitOid}' is not a valid commit.`);
  }
  const { tree: rootTreeOid } = parseCommitObject(commitObj.content);
  if (!rootTreeOid) {
    throw new FlamingoError("INVALID_QUERY", `Git commit '${commitOid}' is missing a root tree.`);
  }

  // 1. Optional `flamingo.jsonc` / `flamingo.json`
  let manifest: Record<string, unknown> = {};
  let manifestFilename: string | null = null;
  for (const filename of PROJECT_MANIFEST_FILENAMES) {
    const text = await readTextFile(deps.readObject, rootTreeOid, filename);
    if (text !== null) {
      manifestFilename = filename;
      let parsed: unknown;
      try {
        parsed = parseJsonc(text, filename);
      } catch (err) {
        throw new FlamingoError(
          "INVALID_QUERY",
          err instanceof Error ? err.message : `Invalid JSONC in ${filename}.`,
        );
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new FlamingoError("INVALID_QUERY", `${filename} must contain a JSON object.`);
      }
      manifest = parsed as Record<string, unknown>;
      break;
    }
  }

  // 2. Security Rules + index specifications
  let rulesSource: string;
  if (manifest.rules !== undefined) {
    if (typeof manifest.rules !== "string" || !manifest.rules.trim()) {
      throw new FlamingoError("INVALID_QUERY", `${manifestFilename ?? "flamingo.jsonc"}: 'rules' must be a non-empty file path string.`);
    }
    const rulesPath = normalizeRelPath(manifest.rules, "manifest.rules");
    const text = await readTextFile(deps.readObject, rootTreeOid, rulesPath);
    if (text === null) {
      throw new FlamingoError("INVALID_QUERY", `Rules file '${rulesPath}' referenced by ${manifestFilename ?? "flamingo.jsonc"} was not found in the commit.`);
    }
    rulesSource = text;
  } else {
    const defaultText = await readTextFile(deps.readObject, rootTreeOid, DEFAULT_RULES_FILENAME);
    rulesSource = defaultText ?? DEFAULT_RULES_SOURCE;
  }

  const preparedRules = prepareRulesBundle({
    rules: rulesSource,
    indexes: manifest.indexes ?? [],
    indexedFields: manifest.indexedFields ?? [],
    fullTextFields: manifest.fullTextFields ?? [],
    vectorFields: manifest.vectorFields ?? [],
  });
  if (!preparedRules.ok) {
    const summary = preparedRules.diagnostics
      .map((d) => (d.line ? `${d.message} (line ${d.line}, column ${d.column})` : d.message))
      .join("; ");
    throw new FlamingoError("INVALID_RULES", `Invalid Security Rules or index configuration: ${summary}`, {
      details: { diagnostics: preparedRules.diagnostics },
    });
  }
  const rules = preparedRules.bundle;

  // 3. Outside API manifests (`apis/*.jsonc`, `apis/*.json`, or inline `manifest.apis`)
  const apisById = new Map<string, SiteApi>();
  const registerApi = (id: string, raw: unknown, sourceLabel: string) => {
    validateApiId(id, sourceLabel);
    if (apisById.has(id)) {
      throw new FlamingoError("INVALID_QUERY", `Duplicate API manifest '${id}' (${sourceLabel}).`);
    }
    const sanitized = sanitizeApiManifestSecrets(raw, sourceLabel);
    const parsed = parsePageApi(sanitized);
    apisById.set(id, parsed);
  };

  if (manifest.apis !== undefined && typeof manifest.apis === "object" && manifest.apis !== null && !Array.isArray(manifest.apis)) {
    for (const [id, raw] of Object.entries(manifest.apis as Record<string, unknown>)) {
      registerApi(id, raw, `${manifestFilename ?? "flamingo.jsonc"}#apis.${id}`);
    }
  } else if (manifest.apis !== undefined && typeof manifest.apis !== "string") {
    throw new FlamingoError(
      "INVALID_QUERY",
      `${manifestFilename ?? "flamingo.jsonc"}: 'apis' must be a directory path string or an object map.`,
    );
  } else {
    const explicitApisDir = typeof manifest.apis === "string" ? normalizeRelPath(manifest.apis, "manifest.apis") : null;
    const apisDir = explicitApisDir ?? DEFAULT_APIS_DIR;
    const apiFiles = await listDirectoryFiles(deps.readObject, rootTreeOid, apisDir);
    if (explicitApisDir && apiFiles === null) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `APIs directory '${explicitApisDir}' referenced by ${manifestFilename ?? "flamingo.jsonc"} was not found in the commit.`,
      );
    }
    for (const file of apiFiles ?? []) {
      if (file.name.startsWith(".")) continue;
      if (!file.name.endsWith(".jsonc") && !file.name.endsWith(".json")) continue;
      const id = file.name.replace(/\.jsonc?$/i, "");
      const blob = await deps.readObject(file.oid);
      if (!blob || blob.type !== "blob") continue;
      let raw: unknown;
      try {
        raw = parseJsonc(textDecoder.decode(blob.content), file.relPath);
      } catch (err) {
        throw new FlamingoError(
          "INVALID_QUERY",
          err instanceof Error ? err.message : `Invalid JSONC in ${file.relPath}.`,
        );
      }
      registerApi(id, raw, file.relPath);
    }
  }

  const apis = [...apisById.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, api]) => ({ id, api }));

  for (let i = 0; i < apis.length; i++) {
    const current = apis[i]!;
    for (let j = i + 1; j < apis.length; j++) {
      const other = apis[j]!;
      if (current.api.auth.type === "connection" && other.api.auth.type === "connection") continue;
      const clash = current.api.hosts.find((h) => other.api.hosts.includes(h));
      if (clash) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Host '${clash}' is already served by outside API '${current.id}'; each host belongs to one API.`,
          { details: { host: clash, apiId: current.id, conflictingApiId: other.id } },
        );
      }
    }
  }

  // 4. Stored bindings (`manifest.bindings` + convention-based `bindings/*.ts` / `bindings/*.js`)
  const bindingInputs = new Map<string, { description: string; source: string }>();
  const referencedBindingFiles = new Set<string>();

  if (manifest.bindings !== undefined) {
    if (!manifest.bindings || typeof manifest.bindings !== "object" || Array.isArray(manifest.bindings)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `${manifestFilename ?? "flamingo.jsonc"}: 'bindings' must be an object mapping binding names to { description, source }.`,
      );
    }
    for (const [name, spec] of Object.entries(manifest.bindings as Record<string, unknown>)) {
      if (!BINDING_NAME_RE.test(name) || RESERVED_ENV_NAMES.has(name)) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Invalid binding name '${name}' in ${manifestFilename ?? "flamingo.jsonc"}.`,
        );
      }
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Binding '${name}' in ${manifestFilename ?? "flamingo.jsonc"} must be an object with 'description' and 'source'.`,
        );
      }
      const { description, source: sourcePathRaw } = spec as Record<string, unknown>;
      if (typeof description !== "string" || !description.trim()) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Binding '${name}' in ${manifestFilename ?? "flamingo.jsonc"} requires a non-empty 'description'.`,
        );
      }
      if (typeof sourcePathRaw !== "string" || !sourcePathRaw.trim()) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Binding '${name}' in ${manifestFilename ?? "flamingo.jsonc"} requires a 'source' file path.`,
        );
      }
      const sourcePath = normalizeRelPath(sourcePathRaw, `bindings.${name}.source`);
      const sourceText = await readTextFile(deps.readObject, rootTreeOid, sourcePath);
      if (sourceText === null) {
        throw new FlamingoError(
          "INVALID_QUERY",
          `Binding '${name}' source file '${sourcePath}' was not found in the commit.`,
        );
      }
      referencedBindingFiles.add(sourcePath);
      bindingInputs.set(name, { description: description.trim(), source: sourceText });
    }
  }

  const bindingDirFiles = await listDirectoryFiles(deps.readObject, rootTreeOid, DEFAULT_BINDINGS_DIR);
  for (const file of bindingDirFiles ?? []) {
    if (!isBindingSourceFilename(file.name)) continue;
    if (referencedBindingFiles.has(file.relPath)) continue;
    const name = bindingNameFromFilename(file.name);
    if (bindingInputs.has(name)) continue;
    if (!BINDING_NAME_RE.test(name) || RESERVED_ENV_NAMES.has(name)) {
      throw new FlamingoError(
        "INVALID_QUERY",
        `Cannot derive a valid binding name from '${file.relPath}' (got '${name}'). Declare it explicitly in flamingo.jsonc under 'bindings'.`,
      );
    }
    const blob = await deps.readObject(file.oid);
    if (!blob || blob.type !== "blob") continue;
    const sourceText = textDecoder.decode(blob.content);
    bindingInputs.set(name, {
      description: extractLeadingDescription(sourceText, name),
      source: sourceText,
    });
  }

  const bindings: ValidatedBinding[] = [];
  for (const [name, input] of [...bindingInputs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    bindings.push(await deps.validateBindingSource(name, input));
  }

  // 5. What calls the bindings: outside APIs' webhooks, cron schedules (`manifest.schedules`) and triggers (`manifest.triggers`)
  for (const [id, { webhook }] of apisById) if (webhook) assertBindingMethod(`The webhook of API '${id}'`, webhook, bindings);
  const file = manifestFilename ?? "flamingo.jsonc";
  const schedules =
    manifest.schedules === undefined
      ? null
      : parseBindingCallers(file, "schedule", manifest.schedules, BindingScheduleCreateSchema, MAX_SCHEDULES_PER_DATABASE, bindings);
  const triggers = parseBindingCallers(file, "trigger", manifest.triggers ?? [], TriggerSpecSchema, MAX_TRIGGERS_PER_DATABASE, bindings);
  for (const trigger of triggers) {
    const problem = triggerProblem(trigger);
    if (problem) throw new FlamingoError("INVALID_QUERY", `Trigger '${trigger.name}': ${problem}.`);
  }

  return {
    commitOid,
    rules,
    apis,
    bindings,
    schedules,
    triggers,
  };
}
