import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClient, type FlamingoClient } from "@flamingo/client";
import type {
  ActiveRulesBundle,
  AssetIntentResponse,
  QueryResponse,
  SiteRulesBundle,
} from "@flamingo/protocol";

const execFileAsync = promisify(execFile);

/**
 * Talking to a running Flamingo Worker through its public interfaces only: the platform bootstrap
 * (`/_admin/bootstrap`, declared outside production), OAuth 2.1 `client_credentials`, `/mcp`
 * tools, `@flamingo/client`, and the signed URLs the Worker hands out.
 */

/** The values every Worker the tests start is configured with (see `worker-process.ts`). */
export const E2E_SECRETS = {
  PLATFORM_ADMIN_SECRET: "e2e-secret",
  SECRETS_KEY: "e2e-secrets-key",
  SESSION_SECRET: "e2e-session-secret",
} as const;

/** A Flamingo error envelope (`{ code, message, details, hint }`, docs/errors.md) a call failed with. */
export class FlamingoCallError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;
  readonly hint: string | undefined;
  readonly status: number | undefined;

  constructor(envelope: { code: string; message: string; details?: unknown; hint?: string }, status?: number) {
    super(`${envelope.code}: ${envelope.message}`);
    this.code = envelope.code;
    this.details = (envelope.details ?? {}) as Record<string, unknown>;
    this.hint = envelope.hint;
    this.status = status;
  }
}

/** The error envelope of a failed HTTP response. */
export async function errorOf(res: Response): Promise<FlamingoCallError> {
  const text = await res.text();
  try {
    const body = JSON.parse(text) as { error?: { code: string; message: string } } & { code?: string; message?: string };
    const envelope = body.error ?? (body.code ? (body as { code: string; message: string }) : null);
    if (envelope) return new FlamingoCallError(envelope, res.status);
  } catch {
    // not JSON
  }
  return new FlamingoCallError({ code: `HTTP_${res.status}`, message: text.slice(0, 500) }, res.status);
}

export interface Org {
  baseUrl: string;
  orgId: string;
  ownerUserId: string;
  /** The bootstrapped admin agent's principal ID (also has a real MemberDO in this org). */
  agentId: string;
  /** The owner's API key (all scopes), which signs them in where there is no Bouncer. */
  ownerApiKey: string;
  /** OAuth 2.1 access token of the organization's admin agent (all scopes). */
  token: string;
  mcp: McpClient;
  /** `/mcp` as the same agent with a token narrowed to `scopes` (e.g. `["data:read"]`). */
  mcpWithScopes(scopes: string[]): Promise<McpClient>;
  /** `@flamingo/client` for one of the organization's sites, as the admin agent. */
  client(siteId: string): FlamingoClient;
}

/** A new organization with an owner and an admin agent (scopes `*`), and the agent's access token. */
export async function bootstrapOrg(baseUrl: string, name = "E2E Org"): Promise<Org> {
  const bootRes = await fetch(`${baseUrl}/_admin/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Flamingo-Platform-Secret": E2E_SECRETS.PLATFORM_ADMIN_SECRET },
    body: JSON.stringify({ orgName: name, ownerName: "Owner", agentName: "e2e-agent", agentScopes: ["*"] }),
  });
  if (bootRes.status !== 201) throw await errorOf(bootRes);
  const boot = (await bootRes.json()) as {
    orgId: string;
    ownerUserId: string;
    ownerApiKey: string;
    agent: { agentId: string; clientId: string; clientSecret: string };
  };
  const tokenFor = async (scopes?: string[]): Promise<string> => {
    const tokRes = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        org_id: boot.orgId,
        client_id: boot.agent.clientId,
        client_secret: boot.agent.clientSecret,
        ...(scopes ? { scope: scopes.join(" ") } : {}),
      }),
    });
    if (tokRes.status !== 200) throw await errorOf(tokRes);
    return ((await tokRes.json()) as { access_token: string }).access_token;
  };
  const token = await tokenFor();
  return {
    baseUrl,
    orgId: boot.orgId,
    ownerUserId: boot.ownerUserId,
    agentId: boot.agent.agentId,
    ownerApiKey: boot.ownerApiKey,
    token,
    mcp: new McpClient(baseUrl, token),
    mcpWithScopes: async (scopes) => new McpClient(baseUrl, await tokenFor(scopes)),
    client: (siteId) => createClient({ url: baseUrl, orgId: boot.orgId, siteId, getToken: () => token, cache: false }),
  };
}

/** Flamingo's OAuth 2.1 Streamable HTTP `/mcp` endpoint (JSON-RPC 2.0 `tools/call`). */
export class McpClient {
  readonly #baseUrl: string;
  readonly #token: string;
  #id = 0;

  constructor(baseUrl: string, token: string) {
    this.#baseUrl = baseUrl;
    this.#token = token;
  }

  /** Call a tool; a failed call throws its error envelope as a {@link FlamingoCallError}. */
  async call<T = Record<string, unknown>>(tool: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${this.#baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.#token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++this.#id, method: "tools/call", params: { name: tool, arguments: args } }),
    });
    if (!res.ok) throw await errorOf(res);
    const raw = await res.text();
    const data = raw
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    const payload = JSON.parse(data.length > 0 ? data[data.length - 1]! : raw) as {
      result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      error?: { message: string };
    };
    if (payload.error) throw new Error(`MCP JSON-RPC error calling ${tool}: ${payload.error.message}`);
    const text = payload.result?.content?.[0]?.text ?? "{}";
    const body = (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text) as unknown;
    if (payload.result?.isError) {
      const envelope = (body as { error?: { code: string; message: string } }).error;
      throw envelope ? new FlamingoCallError(envelope) : new Error(`MCP tool '${tool}' failed: ${text}`);
    }
    return body as T;
  }

  /** Call a tool expected to fail; returns its error envelope. */
  async fails(tool: string, args: Record<string, unknown> = {}): Promise<FlamingoCallError> {
    try {
      await this.call(tool, args);
    } catch (err) {
      if (err instanceof FlamingoCallError) return err;
      throw err;
    }
    throw new Error(`Expected ${tool} to fail, but it succeeded.`);
  }
}

/**
 * Wait for `probe` to return a value (anything but `undefined`), checking again as soon as the
 * previous check answered (with a short pause), until `timeoutMs` passes. The last error or value
 * is reported on timeout. Never a fixed sleep: it returns the moment the condition holds.
 */
export async function eventually<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  { timeoutMs = 30_000, intervalMs = 100 }: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = "never checked";
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
      last = "condition not met";
    } catch (err) {
      last = err;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}: ${last instanceof Error ? last.message : String(last)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Run `call` as a client would against a retryable failure: retry while it fails with
 * `retryableCode` (e.g. `INDEX_REBUILDING`), with backoff, until `timeoutMs`. Any other error ends it.
 */
export async function retryWhile<T>(retryableCode: string, call: () => Promise<T>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (let delay = 100; ; delay = Math.min(delay * 2, 2_000)) {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof FlamingoCallError) || err.code !== retryableCode || Date.now() + delay > deadline) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

/** A new site (the creating agent is its owner); returns its id. */
export async function createSite(org: Org, name: string): Promise<string> {
  const created = await org.mcp.call<{ id: string }>("site_manage", { action: "create", name });
  return created.id;
}

/** Alias for {@link createSite}. */
export const createDatabase = createSite;

/** Records in `collection`, as `{ id, data }`, in batches of 100 (`records_mutate`'s maximum), `concurrency` batches at once. */
export async function writeRecords(
  org: Org,
  siteId: string,
  collection: string,
  records: Array<{ id: string; data: Record<string, unknown> }>,
  concurrency = 4,
): Promise<void> {
  const batches: Array<typeof records> = [];
  for (let i = 0; i < records.length; i += 100) batches.push(records.slice(i, i + 100));
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++]!;
      await org.mcp.call("records_mutate", {
        siteId,
        operations: batch.map((r) => ({ op: "create", collection, id: r.id, data: r.data })),
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
}

/** `records_query`. */
export function query(org: Org, siteId: string, input: Record<string, unknown>): Promise<QueryResponse> {
  return org.mcp.call<QueryResponse>("records_query", { siteId, ...input });
}

/** Every record of a collection (matching `where`, if given), read page by page (100 at a time), keyed by id. */
export async function readAll(
  org: Org,
  siteId: string,
  collection: string,
  where?: Record<string, unknown>,
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  let cursor: string | null = null;
  do {
    const page: QueryResponse = await query(org, siteId, { collection, limit: 100, cursor, ...(where ? { where } : {}) });
    for (const r of page.records) out.set(r.id, r.data);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

export function rulesGet(org: Org, siteId: string): Promise<ActiveRulesBundle> {
  return org.mcp.call<ActiveRulesBundle>("rules_inspect", { siteId, action: "get" });
}

/** The active rules & index bundle shape returned by `rules_inspect(get)`. */
export function bundleOf(active: ActiveRulesBundle): SiteRulesBundle {
  return {
    rules: active.rules,
    indexes: active.indexes,
    indexedFields: active.indexedFields,
    fullTextFields: active.fullTextFields,
    vectorFields: active.vectorFields,
  };
}

/** Deploy `bundle` (`flamingo.rules` + `flamingo.jsonc`) via Git push to `refs/heads/main`. */
export async function planAndApply(org: Org, siteId: string, bundle: SiteRulesBundle): Promise<ActiveRulesBundle> {
  const dir = await mkdtemp(join(tmpdir(), "flamingo-e2e-git-"));
  const remoteUrl = `${org.baseUrl}/v1/orgs/${encodeURIComponent(org.orgId)}/sites/${encodeURIComponent(siteId)}/git`;
  const authHeader = `http.extraHeader=Authorization: Bearer ${org.token}`;
  const git = (args: string[]) => execFileAsync("git", ["-c", authHeader, ...args], { cwd: dir });
  try {
    await git(["init", "-b", "main"]);
    await git(["config", "user.name", "E2E"]);
    await git(["config", "user.email", "e2e@flamingo.test"]);
    await git(["remote", "add", "origin", remoteUrl]);
    await git(["fetch", "origin", "main"]).catch(() => {});
    await git(["reset", "--hard", "FETCH_HEAD"]).catch(() => {});
    await writeFile(join(dir, "flamingo.rules"), bundle.rules, "utf8");
    const manifest: Record<string, unknown> = {
      ...(bundle.indexes && bundle.indexes.length > 0 ? { indexes: bundle.indexes } : {}),
      ...(bundle.indexedFields && bundle.indexedFields.length > 0 ? { indexedFields: bundle.indexedFields } : {}),
      ...(bundle.fullTextFields && bundle.fullTextFields.length > 0 ? { fullTextFields: bundle.fullTextFields } : {}),
      ...(bundle.vectorFields && bundle.vectorFields.length > 0 ? { vectorFields: bundle.vectorFields } : {}),
    };
    await writeFile(join(dir, "flamingo.jsonc"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
    await git(["add", "flamingo.rules", "flamingo.jsonc"]);
    await git(["commit", "--allow-empty", "-m", "Update rules and indexes"]);
    await git(["push", "origin", "HEAD:refs/heads/main"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return rulesGet(org, siteId);
}

/** Apply the rules in force with `change` made to their field settings. */
export async function changeFieldSettings(
  org: Org,
  siteId: string,
  change: (bundle: SiteRulesBundle) => SiteRulesBundle,
): Promise<ActiveRulesBundle> {
  return planAndApply(org, siteId, change(bundleOf(await rulesGet(org, siteId))));
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Deterministic pseudo-random bytes (xorshift), so a failure can be reproduced byte for byte. */
export function pseudoRandomBytes(size: number, seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(size));
  const view = new DataView(out.buffer);
  let x = seed >>> 0 || 1;
  let i = 0;
  for (; i + 4 <= size; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    view.setUint32(i, x >>> 0, true);
  }
  for (; i < size; i++) out[i] = i & 0xff;
  return out;
}

/** A file as an expanded `$asset` value in a record read (with its signed download URL). */
export interface ExpandedAsset {
  $asset: string;
  url: string;
  sizeBytes: number;
  mimeType: string;
  sha256: string | null;
}

/** Download a file through its signed URL; asserts success. */
export async function download(url: string, init?: RequestInit): Promise<{ res: Response; bytes: Uint8Array<ArrayBuffer> }> {
  const res = await fetch(url, init);
  if (!res.ok) throw await errorOf(res);
  return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
}

/** Upload a small file in one step (`assets_write` with `action: "upload"` and `contentBase64`). */
export async function uploadInline(org: Org, siteId: string, filename: string, mimeType: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const res = await org.mcp.call<{ assetId: string }>("assets_write", {
    action: "upload",
    siteId,
    filename,
    mimeType,
    contentBase64: Buffer.from(bytes).toString("base64"),
  });
  return res.assetId;
}

/** An upload intent (`assets_write` with `action: "upload"` and `sizeBytes`). */
export function uploadIntent(org: Org, siteId: string, filename: string, mimeType: string, sizeBytes: number): Promise<AssetIntentResponse> {
  return org.mcp.call<AssetIntentResponse>("assets_write", { action: "upload", siteId, filename, mimeType, sizeBytes });
}

/** Upload a file of at most one part through its intent's single Worker-signed `PUT`. */
export async function uploadThroughIntent(org: Org, siteId: string, filename: string, mimeType: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const intent = await uploadIntent(org, siteId, filename, mimeType, bytes.byteLength);
  if (!intent.uploadUrl) throw new Error(`Expected a single-PUT intent for ${bytes.byteLength} bytes: ${JSON.stringify(intent)}`);
  const put = await fetch(intent.uploadUrl, { method: "PUT", headers: intent.uploadHeaders, body: bytes });
  if (!put.ok) throw await errorOf(put);
  return intent.assetId;
}
