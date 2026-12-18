// flamingo:bindings/CLOUDFLARE: server-side Cloudflare Ops controller.
//
// Calls https://api.cloudflare.com via the organization's granted "cloudflare" connection
// (zero credentials in browser pages) and caches normalized snapshots into Flamingo collections:
//   - cf_accounts
//   - cf_zones
//   - cf_workers
//   - cf_d1
//   - cf_r2
//   - cf_telemetry
//   - cf_meta/latest
//
// Follows Flamingo's Gatekeeper Capability pattern:
//   - `sync()` enforces `state === "ready"` (fail-closed) and filters shared inventory by org ceiling (`scope: "org"`).
//   - `status()` and `summary()` filter returned items and counts by the caller's grants (`scope: "caller"`).
//   - `openWorker()` and `openZone()` hand out scoped `RpcTarget` capability handles that verify grants on creation
//     and re-verify on every handle read.
import { RpcTarget } from "cloudflare:workers";

interface CfApiEnvelope<T> {
  success?: boolean;
  result?: T;
  errors?: Array<{ code?: number; message?: string }>;
}

interface CfAccountRaw {
  id: string;
  name: string;
  type?: string;
  created_on?: string;
}

interface CfZoneRaw {
  id: string;
  name: string;
  status?: string;
  paused?: boolean;
  plan?: { name?: string };
  name_servers?: string[];
  modified_on?: string;
}

interface CfWorkerRaw {
  id: string;
  etag?: string;
  handlers?: string[];
  compatibility_date?: string;
  usage_model?: string;
  created_on?: string;
  modified_on?: string;
}

interface CfD1Raw {
  uuid: string;
  name: string;
  version?: string;
  num_tables?: number;
  file_size?: number;
  created_at?: string;
}

interface CfR2Raw {
  name: string;
  location?: string;
  storage_class?: string;
  creation_date?: string;
}

interface CloudflareGrantSets {
  accounts: Set<string> | null;
  accountGrants: FlamingoGrantedResource[];
  zones: Set<string> | null;
  workers: Set<string> | null;
  d1: Set<string> | null;
  r2: Set<string> | null;
}

export interface WorkerSummary {
  accountId: string;
  scriptName: string;
  compatibilityDate: string;
  usageModel: string;
  handlers: string[];
  modifiedOn: string | null;
  syncedAt: string | null;
}

export interface ZoneSummary {
  accountId: string;
  zoneId: string;
  name: string;
  status: string;
  paused: boolean;
  plan: string;
  nameServers: string[];
  modifiedOn: string | null;
  syncedAt: string | null;
}

export interface OpsStatus {
  connected: boolean;
  canSync: boolean;
  lastSyncedAt: string | null;
  lastSyncedBy: string | null;
  activeAccountId: string | null;
  activeAccountName: string | null;
  counts: {
    accounts: number;
    zones: number;
    workers: number;
    d1: number;
    r2: number;
  };
  analytics24h: {
    requests: number;
    errors: number;
    subrequests: number;
  } | null;
  lastError: string | null;
}

export interface SyncResult {
  ok: boolean;
  needsConnection?: boolean;
  message: string;
  accountId?: string;
  accountName?: string;
  syncedAt?: string;
  counts?: {
    accounts: number;
    zones: number;
    workers: number;
    d1: number;
    r2: number;
    telemetry: number;
  };
  analytics24h?: {
    requests: number;
    errors: number;
    subrequests: number;
  } | null;
  warnings?: string[];
}

export interface AccountSummary {
  accountId: string;
  name: string;
  zones: number;
  workers: number;
  d1: number;
  r2: number;
  syncedAt: string | null;
}

const CF_BASE = "https://api.cloudflare.com";
const CF_API_ID = "cloudflare";

function isOperator(caller: FlamingoCaller): boolean {
  return caller.roles.includes("owner") || caller.roles.includes("admin");
}

function forbiddenScope(message: string): Error {
  const err = new Error(message) as Error & { code: string; details: Record<string, unknown>; hint: string };
  err.name = "FlamingoError";
  err.code = "FORBIDDEN_SCOPE";
  err.details = {};
  err.hint = "Connect and approve the organization Cloudflare connection before retrying.";
  return err;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function safeDocId(prefix: string, raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  const base = cleaned.length > 80 ? `${cleaned.slice(0, 71)}_${fnv1aHex(raw)}` : cleaned || "item";
  return `${prefix}_${base}`;
}

async function queryAll(
  db: FlamingoDatabase,
  collection: string,
  where?: FlamingoQuery["where"],
): Promise<FlamingoRecord[]> {
  const records: FlamingoRecord[] = [];
  let cursor: string | null = null;
  do {
    const page = await db.query({
      collection,
      ...(where ? { where } : {}),
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

function toGrantSet(grants: FlamingoGrantedResource[]): Set<string> | null {
  return grants.length === 0 ? null : new Set(grants.map((g) => g.id));
}

function emptyGrantSets(): CloudflareGrantSets {
  return {
    accounts: new Set<string>(),
    accountGrants: [],
    zones: new Set<string>(),
    workers: new Set<string>(),
    d1: new Set<string>(),
    r2: new Set<string>(),
  };
}

function unrestrictedGrantSets(): CloudflareGrantSets {
  return {
    accounts: null,
    accountGrants: [],
    zones: null,
    workers: null,
    d1: null,
    r2: null,
  };
}

function isAccountAllowed(allowedAccounts: Set<string> | null, accountId: string): boolean {
  if (!allowedAccounts) return true;
  return accountId.length > 0 && allowedAccounts.has(accountId);
}

async function cfGet<T>(
  api: FlamingoApiCapability,
  path: string,
): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string; authFailure: boolean }> {
  let res: Response;
  try {
    res = await api.fetch(`${CF_BASE}${path}`, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const authFailure = /FORBIDDEN_SCOPE|API_NOT_CONNECTED|needs a current grant|not installed/i.test(msg);
    return { ok: false, status: authFailure ? 403 : 0, message: msg, authFailure };
  }
  const json = (await res.json().catch(() => null)) as CfApiEnvelope<T> | null;
  if (!res.ok || json?.success === false) {
    const errMsg = json?.errors?.[0]?.message || `Cloudflare API returned HTTP ${res.status}`;
    const authFailure = res.status === 401 || res.status === 403 || res.status === 409;
    return { ok: false, status: res.status, message: errMsg, authFailure };
  }
  return { ok: true, data: json?.result as T };
}

async function cfPost<T>(
  api: FlamingoApiCapability,
  path: string,
  body: unknown,
): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }> {
  try {
    const res = await api.fetch(`${CF_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || json?.success === false) {
      const errors = Array.isArray(json?.errors) ? (json.errors as Array<{ message?: string }>) : [];
      return { ok: false, status: res.status, message: errors[0]?.message || `HTTP ${res.status}` };
    }
    return { ok: true, data: json as T };
  } catch (err) {
    return { ok: false, status: 0, message: err instanceof Error ? err.message : String(err) };
  }
}

/** Scoped capability for a single approved Cloudflare Worker script. */
export class WorkerHandle extends RpcTarget {
  #env: BindingEnv;
  #accountId: string;
  #scriptName: string;

  constructor(env: BindingEnv, accountId: string, scriptName: string) {
    super();
    this.#env = env;
    this.#accountId = accountId;
    this.#scriptName = scriptName;
  }

  /** The approved Cloudflare account ID this capability is bound to. */
  get accountId(): string {
    return this.#accountId;
  }

  /** The approved Cloudflare Worker script name this capability is bound to. */
  get scriptName(): string {
    return this.#scriptName;
  }

  /** Return the cached snapshot record for this Worker script, or null if not yet synced. */
  async get(): Promise<FlamingoRecord | null> {
    const api = this.#env.APIS.open(CF_API_ID);
    await api.assertAllowed("account", this.#accountId);
    await api.assertAllowed("worker", `${this.#accountId}/${this.#scriptName}`);

    const bySafeId = await this.#env.DB.get(`cf_workers/${safeDocId("wrk", `${this.#accountId}_${this.#scriptName}`)}`);
    if (bySafeId) {
      const data = bySafeId.data as Record<string, unknown>;
      if (data.accountId === this.#accountId && data.scriptName === this.#scriptName) {
        return bySafeId;
      }
    }

    let cursor: string | null = null;
    do {
      const page = await this.#env.DB.query({
        collection: "cf_workers",
        where: { accountId: { $eq: this.#accountId } },
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      const match = page.records.find((r) => {
        const data = r.data as Record<string, unknown>;
        return data.accountId === this.#accountId && data.scriptName === this.#scriptName;
      });
      if (match) return match;
      cursor = page.nextCursor;
    } while (cursor);
    return null;
  }

  /** Return a concise summary for this Worker script, or null if not yet synced. */
  async summary(): Promise<WorkerSummary | null> {
    const record = await this.get();
    if (!record) return null;
    const data = record.data as Record<string, unknown>;
    return {
      accountId: typeof data.accountId === "string" ? data.accountId : this.#accountId,
      scriptName: typeof data.scriptName === "string" ? data.scriptName : this.#scriptName,
      compatibilityDate: typeof data.compatibilityDate === "string" ? data.compatibilityDate : "—",
      usageModel: typeof data.usageModel === "string" ? data.usageModel : "standard",
      handlers: Array.isArray(data.handlers) ? data.handlers.map((h) => String(h)) : [],
      modifiedOn: typeof data.modifiedOn === "string" ? data.modifiedOn : null,
      syncedAt: typeof data.syncedAt === "string" ? data.syncedAt : null,
    };
  }
}

/** Scoped capability for a single approved Cloudflare DNS zone. */
export class ZoneHandle extends RpcTarget {
  #env: BindingEnv;
  #zoneId: string;

  constructor(env: BindingEnv, zoneId: string) {
    super();
    this.#env = env;
    this.#zoneId = zoneId;
  }

  /** The approved Cloudflare zone ID this capability is bound to. */
  get zoneId(): string {
    return this.#zoneId;
  }

  /** Return the cached snapshot record for this DNS zone, or null if not yet synced. */
  async get(): Promise<FlamingoRecord | null> {
    const api = this.#env.APIS.open(CF_API_ID);
    await api.assertAllowed("zone", this.#zoneId);

    let record = await this.#env.DB.get(`cf_zones/${safeDocId("zone", this.#zoneId)}`);
    if (record) {
      const data = record.data as Record<string, unknown>;
      if (data.zoneId !== undefined && data.zoneId !== this.#zoneId) {
        record = null;
      }
    }
    if (!record) {
      let cursor: string | null = null;
      do {
        const page = await this.#env.DB.query({
          collection: "cf_zones",
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        record =
          page.records.find((r) => {
            const data = r.data as Record<string, unknown>;
            return data.zoneId === this.#zoneId || r.id === this.#zoneId;
          }) ?? null;
        if (record) break;
        cursor = page.nextCursor;
      } while (cursor);
    }
    if (record) {
      const acctId = (record.data as Record<string, unknown>).accountId;
      if (typeof acctId === "string" && acctId.length > 0) {
        await api.assertAllowed("account", acctId);
      }
    }
    return record;
  }

  /** Return a concise summary for this DNS zone, or null if not yet synced. */
  async summary(): Promise<ZoneSummary | null> {
    const record = await this.get();
    if (!record) return null;
    const data = record.data as Record<string, unknown>;
    return {
      accountId: typeof data.accountId === "string" ? data.accountId : "",
      zoneId: typeof data.zoneId === "string" ? data.zoneId : this.#zoneId,
      name: typeof data.name === "string" ? data.name : this.#zoneId,
      status: typeof data.status === "string" ? data.status : "unknown",
      paused: Boolean(data.paused),
      plan: typeof data.plan === "string" ? data.plan : "Free",
      nameServers: Array.isArray(data.nameServers) ? data.nameServers.map((ns) => String(ns)) : [],
      modifiedOn: typeof data.modifiedOn === "string" ? data.modifiedOn : null,
      syncedAt: typeof data.syncedAt === "string" ? data.syncedAt : null,
    };
  }
}

/** Cloudflare Ops binding: syncs live Cloudflare inventory and hands out grant-scoped Worker and Zone handles. */
export default class CloudflareOps {
  declare private env: BindingEnv;

  /** Return the current sync metadata, caller-scoped counts, and whether the caller can trigger a sync. */
  async status(): Promise<OpsStatus> {
    const meta = await this.env.DB.get("cf_meta/latest");
    const data = (meta?.data ?? {}) as Record<string, unknown>;
    const demoMode = data.demoMode === true;
    const analytics = (data.analytics24h ?? null) as OpsStatus["analytics24h"];

    const [allowed, accountsRecords, zonesRecords, workersRecords, d1Records, r2Records] = await Promise.all([
      this.#resolveGrants("caller", { allowDemoSample: demoMode }),
      queryAll(this.env.DB, "cf_accounts"),
      queryAll(this.env.DB, "cf_zones"),
      queryAll(this.env.DB, "cf_workers"),
      queryAll(this.env.DB, "cf_d1"),
      queryAll(this.env.DB, "cf_r2"),
    ]);

    const visibleAccounts = accountsRecords.filter((r) => {
      const acctId = typeof r.data.accountId === "string" ? r.data.accountId : r.id;
      return isAccountAllowed(allowed.accounts, acctId);
    });

    const rawActiveAccountId = typeof data.activeAccountId === "string" ? data.activeAccountId : null;
    const rawActiveAccountName = typeof data.activeAccountName === "string" ? data.activeAccountName : null;

    let activeAccountId: string | null = null;
    let activeAccountName: string | null = null;
    if (rawActiveAccountId && isAccountAllowed(allowed.accounts, rawActiveAccountId)) {
      activeAccountId = rawActiveAccountId;
      activeAccountName = rawActiveAccountName;
    } else if (visibleAccounts.length > 0) {
      const first = visibleAccounts[0]!;
      activeAccountId = typeof first.data.accountId === "string" ? first.data.accountId : first.id;
      activeAccountName = typeof first.data.name === "string" ? first.data.name : activeAccountId;
    }

    const matchesScope = (recAccountId: string): boolean => {
      if (!isAccountAllowed(allowed.accounts, recAccountId)) return false;
      if (activeAccountId && recAccountId && recAccountId !== activeAccountId) return false;
      return true;
    };

    const visibleZones = zonesRecords.filter((r) => {
      const recAccountId = typeof r.data.accountId === "string" ? r.data.accountId : "";
      if (!matchesScope(recAccountId)) return false;
      const zoneId = typeof r.data.zoneId === "string" ? r.data.zoneId : r.id;
      return !allowed.zones || allowed.zones.has(zoneId);
    });

    const visibleWorkers = workersRecords.filter((r) => {
      const recAccountId = typeof r.data.accountId === "string" ? r.data.accountId : "";
      if (!matchesScope(recAccountId)) return false;
      const scriptName = typeof r.data.scriptName === "string" ? r.data.scriptName : r.id;
      return !allowed.workers || allowed.workers.has(`${recAccountId}/${scriptName}`);
    });

    const visibleD1 = d1Records.filter((r) => {
      const recAccountId = typeof r.data.accountId === "string" ? r.data.accountId : "";
      if (!matchesScope(recAccountId)) return false;
      const uuid = typeof r.data.uuid === "string" ? r.data.uuid : r.id;
      return !allowed.d1 || allowed.d1.has(uuid);
    });

    const visibleR2 = r2Records.filter((r) => {
      const recAccountId = typeof r.data.accountId === "string" ? r.data.accountId : "";
      if (!matchesScope(recAccountId)) return false;
      const name = typeof r.data.name === "string" ? r.data.name : r.id;
      return !allowed.r2 || allowed.r2.has(`${recAccountId}/${name}`);
    });

    return {
      connected: Boolean(data.connected),
      canSync: isOperator(this.env.CALLER),
      lastSyncedAt: typeof data.lastSyncedAt === "string" ? data.lastSyncedAt : null,
      lastSyncedBy: typeof data.lastSyncedBy === "string" ? data.lastSyncedBy : null,
      activeAccountId,
      activeAccountName,
      counts: {
        accounts: visibleAccounts.length,
        zones: visibleZones.length,
        workers: visibleWorkers.length,
        d1: visibleD1.length,
        r2: visibleR2.length,
      },
      analytics24h: activeAccountId ? analytics : null,
      lastError: typeof data.lastError === "string" ? data.lastError : null,
    };
  }

  /** Return a compact, caller-scoped summary of cached inventory for an account. */
  async summary(accountId?: string): Promise<AccountSummary | null> {
    const meta = await this.env.DB.get("cf_meta/latest");
    const metaData = (meta?.data ?? {}) as Record<string, unknown>;
    const demoMode = metaData.demoMode === true;
    const [allowed, accountsRecords] = await Promise.all([
      this.#resolveGrants("caller", { allowDemoSample: demoMode }),
      queryAll(this.env.DB, "cf_accounts"),
    ]);

    const visibleAccounts = accountsRecords.filter((r) => {
      const acctId = typeof r.data.accountId === "string" ? r.data.accountId : r.id;
      return isAccountAllowed(allowed.accounts, acctId);
    });

    const requested = typeof accountId === "string" ? accountId.trim() : "";
    let targetId: string | null = null;
    if (requested) {
      if (!isAccountAllowed(allowed.accounts, requested)) return null;
      targetId = requested;
    } else {
      const rawActive = typeof metaData.activeAccountId === "string" ? metaData.activeAccountId : null;
      if (rawActive && isAccountAllowed(allowed.accounts, rawActive)) {
        targetId = rawActive;
      } else if (visibleAccounts.length > 0) {
        const first = visibleAccounts[0]!;
        targetId = typeof first.data.accountId === "string" ? first.data.accountId : first.id;
      }
    }
    if (!targetId) return null;

    const [zonesRecords, workersRecords, d1Records, r2Records] = await Promise.all([
      queryAll(this.env.DB, "cf_zones", { accountId: { $eq: targetId } }),
      queryAll(this.env.DB, "cf_workers", { accountId: { $eq: targetId } }),
      queryAll(this.env.DB, "cf_d1", { accountId: { $eq: targetId } }),
      queryAll(this.env.DB, "cf_r2", { accountId: { $eq: targetId } }),
    ]);

    const account = visibleAccounts.find((r) => {
      const acctId = typeof r.data.accountId === "string" ? r.data.accountId : r.id;
      return acctId === targetId || r.id === targetId || r.id === safeDocId("acc", targetId);
    });

    const visibleZones = zonesRecords.filter((r) => {
      const zoneId = typeof r.data.zoneId === "string" ? r.data.zoneId : r.id;
      return !allowed.zones || allowed.zones.has(zoneId);
    });
    const visibleWorkers = workersRecords.filter((r) => {
      const scriptName = typeof r.data.scriptName === "string" ? r.data.scriptName : r.id;
      return !allowed.workers || allowed.workers.has(`${targetId}/${scriptName}`);
    });
    const visibleD1 = d1Records.filter((r) => {
      const uuid = typeof r.data.uuid === "string" ? r.data.uuid : r.id;
      return !allowed.d1 || allowed.d1.has(uuid);
    });
    const visibleR2 = r2Records.filter((r) => {
      const name = typeof r.data.name === "string" ? r.data.name : r.id;
      return !allowed.r2 || allowed.r2.has(`${targetId}/${name}`);
    });

    return {
      accountId: targetId,
      name: String(account?.data?.name ?? targetId),
      zones: visibleZones.length,
      workers: visibleWorkers.length,
      d1: visibleD1.length,
      r2: visibleR2.length,
      syncedAt: typeof metaData.lastSyncedAt === "string" ? metaData.lastSyncedAt : null,
    };
  }

  /**
   * Hand out a scoped capability for a single Cloudflare Worker script after enforcing the caller's
   * approved `account` and `worker` (`<accountId>/<scriptName>`) grants.
   */
  async openWorker(accountId: string, scriptName: string): Promise<WorkerHandle> {
    if (typeof accountId !== "string" || !accountId.trim()) {
      throw new Error("openWorker() requires a non-empty Cloudflare account ID.");
    }
    if (typeof scriptName !== "string" || !scriptName.trim()) {
      throw new Error("openWorker() requires a non-empty Cloudflare Worker script name.");
    }
    const acct = accountId.trim();
    const script = scriptName.trim();
    const api = this.env.APIS.open(CF_API_ID);
    await api.assertAllowed("account", acct);
    await api.assertAllowed("worker", `${acct}/${script}`);
    return new WorkerHandle(this.env, acct, script);
  }

  /**
   * Hand out a scoped capability for a single Cloudflare DNS zone after enforcing the caller's
   * approved `zone` grant.
   */
  async openZone(zoneId: string): Promise<ZoneHandle> {
    if (typeof zoneId !== "string" || !zoneId.trim()) {
      throw new Error("openZone() requires a non-empty Cloudflare zone ID.");
    }
    const target = zoneId.trim();
    await this.env.APIS.open(CF_API_ID).assertAllowed("zone", target);
    return new ZoneHandle(this.env, target);
  }

  /**
   * Fetch live accounts, zones, Workers, D1 databases, R2 buckets, Observability, and 24h Analytics
   * from Cloudflare within the organization's grant ceiling and persist normalized snapshots into
   * Flamingo collections.
   */
  async sync(accountId?: string): Promise<SyncResult> {
    if (!isOperator(this.env.CALLER)) {
      throw new Error("Only database owners or organization admins can sync live Cloudflare snapshots.");
    }

    // Sync writes shared inventory collections using the organization grant ceiling (never one
    // operator's personal viewer narrowing), and fails closed if the Cloudflare connection is not ready.
    const api = this.env.APIS.open(CF_API_ID);
    const allowed = await this.#resolveGrants("org", { requireReady: true, api });

    const requestedAccountId = typeof accountId === "string" && accountId.trim() ? accountId.trim() : null;
    if (requestedAccountId && allowed.accounts && !allowed.accounts.has(requestedAccountId)) {
      throw forbiddenScope(
        `Cloudflare account '${requestedAccountId}' is outside the organization's approved account grants.`,
      );
    }

    let accounts: CfAccountRaw[];
    if (allowed.accounts) {
      // When explicit org account grants exist, the Cloudflare API proxy restricts requests to
      // /client/v4/accounts/{id}/* (blocking unscoped /client/v4/accounts listing). Use the
      // org-approved account grants directly as the authoritative ceiling.
      accounts = allowed.accountGrants.map((g) => ({
        id: g.id,
        name: typeof g.label === "string" && g.label.trim().length > 0 ? g.label.trim() : g.id,
        type: "standard",
      }));
    } else {
      const accountsRes = await cfGet<CfAccountRaw[]>(api, "/client/v4/accounts?per_page=50");
      if (!accountsRes.ok) {
        if (accountsRes.authFailure) {
          return {
            ok: false,
            needsConnection: true,
            message:
              "Connect and approve the 'cloudflare' organization connection in Settings -> Connections (with automation enabled for server bindings).",
          };
        }
        return {
          ok: false,
          message: `Failed to list Cloudflare accounts: ${accountsRes.message}`,
        };
      }
      accounts = Array.isArray(accountsRes.data) ? accountsRes.data : [];
    }
    if (accounts.length === 0) {
      return {
        ok: false,
        message: allowed.accounts
          ? "No approved Cloudflare accounts matched the token's accessible accounts."
          : "The Cloudflare token returned zero accessible accounts. Check its account read permissions.",
      };
    }

    const active = (requestedAccountId ? accounts.find((a) => a.id === requestedAccountId) : accounts[0]) ?? accounts[0]!;
    const syncedAt = new Date().toISOString();
    const warnings: string[] = [];

    const now = new Date();
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const graphqlQuery = {
      query: `query Workers24h($accountTag: String!, $since: Time!, $until: Time!) {
        viewer {
          accounts(filter: { accountTag: $accountTag }) {
            workersInvocationsAdaptive(limit: 50, filter: { datetime_geq: $since, datetime_leq: $until }) {
              sum { requests errors subrequests }
              dimensions { scriptName }
            }
          }
        }
      }`,
      variables: { accountTag: active.id, since, until: now.toISOString() },
    };

    const telemetryQuery = {
      timeframe: { from: Date.now() - 24 * 60 * 60 * 1000, to: Date.now() },
      limit: 25,
      parameters: {
        calculations: [{ operator: "count" }],
        groupBys: [{ type: "string", value: "$metadata.service" }],
      },
    };

    const [zonesRes, workersRes, d1Res, r2Res, gqlRes, obsRes] = await Promise.all([
      cfGet<CfZoneRaw[]>(api, `/client/v4/zones?account.id=${encodeURIComponent(active.id)}&per_page=50`),
      cfGet<CfWorkerRaw[]>(api, `/client/v4/accounts/${encodeURIComponent(active.id)}/workers/scripts`),
      cfGet<CfD1Raw[]>(api, `/client/v4/accounts/${encodeURIComponent(active.id)}/d1/database?per_page=50`),
      cfGet<{ buckets?: CfR2Raw[] }>(api, `/client/v4/accounts/${encodeURIComponent(active.id)}/r2/buckets`),
      cfPost<Record<string, unknown>>(api, "/client/v4/graphql", graphqlQuery),
      cfPost<Record<string, unknown>>(
        api,
        `/client/v4/accounts/${encodeURIComponent(active.id)}/workers/observability/telemetry/query`,
        telemetryQuery,
      ),
    ]);

    const rawZones = zonesRes.ok && Array.isArray(zonesRes.data) ? zonesRes.data : [];
    const zones = allowed.zones ? rawZones.filter((z) => allowed.zones!.has(z.id)) : rawZones;
    if (!zonesRes.ok) warnings.push(`Zones: ${zonesRes.message}`);

    const rawWorkers = workersRes.ok && Array.isArray(workersRes.data) ? workersRes.data : [];
    const workers = allowed.workers
      ? rawWorkers.filter((w) => allowed.workers!.has(`${active.id}/${w.id}`))
      : rawWorkers;
    if (!workersRes.ok) warnings.push(`Workers: ${workersRes.message}`);

    const rawD1 = d1Res.ok && Array.isArray(d1Res.data) ? d1Res.data : [];
    const d1Databases = allowed.d1 ? rawD1.filter((d) => allowed.d1!.has(d.uuid)) : rawD1;
    if (!d1Res.ok) warnings.push(`D1: ${d1Res.message}`);

    const rawR2 = r2Res.ok && Array.isArray(r2Res.data?.buckets) ? r2Res.data.buckets : [];
    const r2Buckets = allowed.r2
      ? rawR2.filter((b) => allowed.r2!.has(`${active.id}/${b.name}`))
      : rawR2;
    if (!r2Res.ok) warnings.push(`R2: ${r2Res.message}`);

    let analytics24h: { requests: number; errors: number; subrequests: number } | null = null;
    const telemetryRows: Array<{
      id: string;
      service: string;
      requests: number;
      errors: number;
      subrequests: number;
      source: string;
    }> = [];

    if (gqlRes.ok) {
      const viewer = (gqlRes.data?.data as Record<string, unknown> | undefined)?.viewer as
        | Record<string, unknown>
        | undefined;
      const acctNodes = Array.isArray(viewer?.accounts) ? (viewer.accounts as Array<Record<string, unknown>>) : [];
      const rows = Array.isArray(acctNodes[0]?.workersInvocationsAdaptive)
        ? (acctNodes[0]!.workersInvocationsAdaptive as Array<{
            sum?: { requests?: number; errors?: number; subrequests?: number };
            dimensions?: { scriptName?: string };
          }>)
        : [];
      let totalRequests = 0;
      let totalErrors = 0;
      let totalSubrequests = 0;
      for (const row of rows) {
        const scriptName = row.dimensions?.scriptName || "unknown";
        if (allowed.workers && !allowed.workers.has(`${active.id}/${scriptName}`)) continue;
        const requests = Number(row.sum?.requests ?? 0);
        const errors = Number(row.sum?.errors ?? 0);
        const subrequests = Number(row.sum?.subrequests ?? 0);
        totalRequests += requests;
        totalErrors += errors;
        totalSubrequests += subrequests;
        telemetryRows.push({
          id: safeDocId("gql", `${active.id}_${scriptName}`),
          service: scriptName,
          requests,
          errors,
          subrequests,
          source: "analytics-graphql",
        });
      }
      analytics24h = { requests: totalRequests, errors: totalErrors, subrequests: totalSubrequests };
    } else {
      warnings.push(`Analytics GraphQL: ${gqlRes.message}`);
    }

    if (obsRes.ok && telemetryRows.length === 0) {
      const result = obsRes.data?.result as { events?: Array<Record<string, unknown>> } | undefined;
      const events = Array.isArray(result?.events) ? result.events : [];
      for (let i = 0; i < events.length; i++) {
        const ev = events[i]!;
        const service = String((ev.$metadata as Record<string, unknown> | undefined)?.service ?? `event-${i + 1}`);
        if (allowed.workers && !allowed.workers.has(`${active.id}/${service}`)) continue;
        telemetryRows.push({
          id: safeDocId("obs", `${active.id}_${i}_${service}`),
          service,
          requests: 1,
          errors: 0,
          subrequests: 0,
          source: "workers-observability",
        });
      }
    }

    await this.#replaceCollection(
      "cf_accounts",
      null,
      accounts.map((a) => ({
        id: safeDocId("acc", a.id),
        data: {
          accountId: a.id,
          name: a.name,
          type: a.type ?? "standard",
          createdOn: a.created_on ?? null,
          syncedAt,
        },
      })),
    );

    if (zonesRes.ok) {
      await this.#replaceCollection(
        "cf_zones",
        active.id,
        zones.map((z) => ({
          id: safeDocId("zone", z.id),
          data: {
            accountId: active.id,
            zoneId: z.id,
            name: z.name,
            status: z.status ?? "unknown",
            paused: Boolean(z.paused),
            plan: z.plan?.name ?? "Free",
            nameServers: z.name_servers ?? [],
            modifiedOn: z.modified_on ?? null,
            syncedAt,
          },
        })),
      );
    }

    if (workersRes.ok) {
      await this.#replaceCollection(
        "cf_workers",
        active.id,
        workers.map((w) => ({
          id: safeDocId("wrk", `${active.id}_${w.id}`),
          data: {
            accountId: active.id,
            scriptName: w.id,
            compatibilityDate: w.compatibility_date ?? "—",
            usageModel: w.usage_model ?? "standard",
            handlers: w.handlers ?? [],
            modifiedOn: w.modified_on ?? w.created_on ?? null,
            syncedAt,
          },
        })),
      );
    }

    if (d1Res.ok) {
      await this.#replaceCollection(
        "cf_d1",
        active.id,
        d1Databases.map((d) => ({
          id: safeDocId("d1", d.uuid),
          data: {
            accountId: active.id,
            uuid: d.uuid,
            name: d.name,
            version: d.version ?? "production",
            numTables: Number(d.num_tables ?? 0),
            fileSize: Number(d.file_size ?? 0),
            createdAt: d.created_at ?? null,
            syncedAt,
          },
        })),
      );
    }

    if (r2Res.ok) {
      await this.#replaceCollection(
        "cf_r2",
        active.id,
        r2Buckets.map((b) => ({
          id: safeDocId("r2", `${active.id}_${b.name}`),
          data: {
            accountId: active.id,
            name: b.name,
            location: b.location ?? "auto",
            storageClass: b.storage_class ?? "Standard",
            creationDate: b.creation_date ?? null,
            syncedAt,
          },
        })),
      );
    }

    if (gqlRes.ok || obsRes.ok) {
      await this.#replaceCollection(
        "cf_telemetry",
        active.id,
        telemetryRows.map((row) => ({
          id: row.id,
          data: {
            accountId: active.id,
            service: row.service,
            requests: row.requests,
            errors: row.errors,
            subrequests: row.subrequests,
            source: row.source,
            syncedAt,
          },
        })),
      );
    }

    const allowedAccountIds = new Set(accounts.map((a) => a.id));
    await this.#pruneDisallowedAccountRecords(
      ["cf_zones", "cf_workers", "cf_d1", "cf_r2", "cf_telemetry"],
      allowedAccountIds,
    );

    const metaPayload = {
      connected: true,
      demoMode: false,
      activeAccountId: active.id,
      activeAccountName: active.name,
      lastSyncedAt: syncedAt,
      lastSyncedBy: this.env.CALLER.name ?? this.env.CALLER.uid ?? "Operator",
      counts: {
        accounts: accounts.length,
        zones: zones.length,
        workers: workers.length,
        d1: d1Databases.length,
        r2: r2Buckets.length,
      },
      analytics24h,
      lastError: warnings.length > 0 ? warnings.join(" · ") : null,
    };

    const existingMeta = await this.env.DB.get("cf_meta/latest");
    if (existingMeta) {
      await this.env.DB.update("cf_meta/latest", metaPayload);
    } else {
      await this.env.DB.create("cf_meta", metaPayload, { id: "latest" });
    }

    return {
      ok: true,
      message: `Synced ${active.name} (${zones.length} zones, ${workers.length} Workers, ${d1Databases.length} D1, ${r2Buckets.length} R2).`,
      accountId: active.id,
      accountName: active.name,
      syncedAt,
      counts: {
        accounts: accounts.length,
        zones: zones.length,
        workers: workers.length,
        d1: d1Databases.length,
        r2: r2Buckets.length,
        telemetry: telemetryRows.length,
      },
      analytics24h,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async #resolveGrants(
    scope: "org" | "caller",
    options?: { requireReady?: boolean; allowDemoSample?: boolean; api?: FlamingoApiCapability },
  ): Promise<CloudflareGrantSets> {
    const api = options?.api ?? this.env.APIS.open(CF_API_ID);
    let state: FlamingoApiGrantState;
    try {
      state = await api.state();
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === "NOT_FOUND") {
        if (options?.requireReady) {
          throw forbiddenScope(`API '${CF_API_ID}' is not installed for Cloudflare access.`);
        }
        if (options?.allowDemoSample) return unrestrictedGrantSets();
        return emptyGrantSets();
      }
      throw err;
    }

    if (state !== "ready") {
      if (options?.requireReady) {
        throw forbiddenScope(`API '${CF_API_ID}' is not ready (state '${state}') for Cloudflare access.`);
      }
      if (options?.allowDemoSample) return unrestrictedGrantSets();
      return emptyGrantSets();
    }

    const [accounts, zones, workers, d1, r2] = await Promise.all([
      api.grants({ kind: "account", scope }),
      api.grants({ kind: "zone", scope }),
      api.grants({ kind: "worker", scope }),
      api.grants({ kind: "d1", scope }),
      api.grants({ kind: "r2_bucket", scope }),
    ]);

    return {
      accounts: toGrantSet(accounts),
      accountGrants: accounts,
      zones: toGrantSet(zones),
      workers: toGrantSet(workers),
      d1: toGrantSet(d1),
      r2: toGrantSet(r2),
    };
  }

  async #pruneDisallowedAccountRecords(
    collections: readonly string[],
    allowedAccountIds: Set<string>,
  ): Promise<void> {
    const pages = await Promise.all(collections.map((collection) => queryAll(this.env.DB, collection)));
    const ops: FlamingoBatchOperation[] = [];
    for (const records of pages) {
      for (const record of records) {
        const recAccountId = typeof record.data.accountId === "string" ? record.data.accountId : "";
        if (!allowedAccountIds.has(recAccountId)) {
          ops.push({ op: "delete", path: record.path });
        }
      }
    }
    for (let i = 0; i < ops.length; i += 80) {
      await this.env.DB.batch(ops.slice(i, i + 80));
    }
  }

  async #replaceCollection(
    collection: string,
    accountId: string | null,
    nextItems: Array<{ id: string; data: Record<string, unknown> }>,
  ): Promise<void> {
    const existingRecords = await queryAll(
      this.env.DB,
      collection,
      accountId ? { accountId: { $eq: accountId } } : undefined,
    );

    const existingIds = new Set(existingRecords.map((r) => r.id));
    const nextIds = new Set(nextItems.map((item) => item.id));

    const ops: FlamingoBatchOperation[] = [];

    for (const item of nextItems) {
      if (existingIds.has(item.id)) {
        ops.push({ op: "update", path: `${collection}/${item.id}`, data: item.data });
      } else {
        ops.push({ op: "create", collection, id: item.id, data: item.data });
      }
    }
    for (const record of existingRecords) {
      if (!nextIds.has(record.id)) {
        ops.push({ op: "delete", path: record.path });
      }
    }

    for (let i = 0; i < ops.length; i += 80) {
      await this.env.DB.batch(ops.slice(i, i + 80));
    }
  }
}
