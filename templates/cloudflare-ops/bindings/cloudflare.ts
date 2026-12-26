// flamingo:bindings/CLOUDFLARE: server-side Cloudflare Ops controller.
// Calls https://api.cloudflare.com via native fetch() (routed through flamingo:apis/cloudflare)
// and caches snapshots in cf_accounts, cf_zones, cf_workers, cf_d1, cf_r2, cf_telemetry, cf_meta.

interface CfEnvelope<T> { success?: boolean; result?: T; errors?: Array<{ message?: string }> }
interface CfAccountRaw { id: string; name: string; type?: string; created_on?: string }
interface CfZoneRaw { id: string; name: string; status?: string; paused?: boolean; plan?: { name?: string }; name_servers?: string[]; modified_on?: string }
interface CfWorkerRaw { id: string; handlers?: string[]; compatibility_date?: string; usage_model?: string; created_on?: string; modified_on?: string }
interface CfD1Raw { uuid: string; name: string; version?: string; num_tables?: number; file_size?: number; created_at?: string }
interface CfR2Raw { name: string; location?: string; storage_class?: string; creation_date?: string }

export interface OpsStatus {
  connected: boolean;
  canSync: boolean;
  lastSyncedAt: string | null;
  lastSyncedBy: string | null;
  activeAccountId: string | null;
  activeAccountName: string | null;
  counts: { accounts: number; zones: number; workers: number; d1: number; r2: number };
  analytics24h: { requests: number; errors: number; subrequests: number } | null;
  lastError: string | null;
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

export interface SyncResult {
  ok: boolean;
  needsConnection?: boolean;
  message: string;
  accountId?: string;
  accountName?: string;
  syncedAt?: string;
  counts?: { accounts: number; zones: number; workers: number; d1: number; r2: number; telemetry: number };
  analytics24h?: { requests: number; errors: number; subrequests: number } | null;
  warnings?: string[];
}

const CF_BASE = "https://api.cloudflare.com";
const CF_HEADERS = { "X-Flamingo-Api": "cloudflare", Accept: "application/json" };

const isOperator = (caller: FlamingoCaller): boolean => caller.roles.includes("owner") || caller.roles.includes("admin");
const safeDocId = (prefix: string, raw: string): string => `${prefix}_${raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "item"}`;

async function queryAll(db: FlamingoDatabase, collection: string, where?: FlamingoQuery["where"]): Promise<FlamingoRecord[]> {
  const records: FlamingoRecord[] = [];
  let cursor: string | null = null;
  do {
    const page = await db.query({ collection, ...(where ? { where } : {}), limit: 100, ...(cursor ? { cursor } : {}) });
    records.push(...page.records);
    cursor = page.nextCursor;
  } while (cursor);
  return records;
}

async function cfRequest<T>(
  path: string,
  body?: unknown,
): Promise<{ ok: true; data: T } | { ok: false; message: string; authFailure: boolean }> {
  try {
    const res = await fetch(`${CF_BASE}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? CF_HEADERS : { ...CF_HEADERS, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json().catch(() => null)) as CfEnvelope<T> | null;
    if (!res.ok || json?.success === false) {
      const message = json?.errors?.[0]?.message || `Cloudflare API returned HTTP ${res.status}`;
      return { ok: false, message, authFailure: res.status === 401 || res.status === 403 || res.status === 409 };
    }
    return { ok: true, data: (body === undefined ? json?.result : json) as T };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message, authFailure: /FORBIDDEN_SCOPE|API_NOT_CONNECTED|needs a current grant|not installed/i.test(message) };
  }
}

/**
 * A Cloudflare account: whether it is connected, a summary, and a sync that takes a snapshot of its zones,
 * Workers, D1, R2 and a day of traffic.
 */
export default class CloudflareOps {
  declare private env: BindingEnv;

  /** Return current sync status, cached inventory counts, and whether the caller can trigger a sync. */
  async status(): Promise<OpsStatus> {
    const meta = await this.env.DB.get("cf_meta/latest");
    const d = (meta?.data ?? {}) as Record<string, unknown>;
    const counts = (d.counts ?? {}) as Record<string, number>;
    return {
      connected: Boolean(d.connected),
      canSync: isOperator(this.env.CALLER),
      lastSyncedAt: typeof d.lastSyncedAt === "string" ? d.lastSyncedAt : null,
      lastSyncedBy: typeof d.lastSyncedBy === "string" ? d.lastSyncedBy : null,
      activeAccountId: typeof d.activeAccountId === "string" ? d.activeAccountId : null,
      activeAccountName: typeof d.activeAccountName === "string" ? d.activeAccountName : null,
      counts: {
        accounts: Number(counts.accounts ?? 0),
        zones: Number(counts.zones ?? 0),
        workers: Number(counts.workers ?? 0),
        d1: Number(counts.d1 ?? 0),
        r2: Number(counts.r2 ?? 0),
      },
      analytics24h: (d.analytics24h as OpsStatus["analytics24h"]) ?? null,
      lastError: typeof d.lastError === "string" ? d.lastError : null,
    };
  }

  /** Return per-account resource counts from cached snapshots. */
  async summary(): Promise<AccountSummary[]> {
    const [accounts, zones, workers, d1, r2] = await Promise.all([
      queryAll(this.env.DB, "cf_accounts"),
      queryAll(this.env.DB, "cf_zones"),
      queryAll(this.env.DB, "cf_workers"),
      queryAll(this.env.DB, "cf_d1"),
      queryAll(this.env.DB, "cf_r2"),
    ]);
    const countFor = (list: FlamingoRecord[], accountId: string): number =>
      list.filter((r) => r.data.accountId === accountId).length;
    return accounts.map((acc) => {
      const accountId = String(acc.data.accountId ?? acc.id);
      return {
        accountId,
        name: String(acc.data.name ?? accountId),
        zones: countFor(zones, accountId),
        workers: countFor(workers, accountId),
        d1: countFor(d1, accountId),
        r2: countFor(r2, accountId),
        syncedAt: typeof acc.data.syncedAt === "string" ? acc.data.syncedAt : null,
      };
    });
  }

  /** Sync live Cloudflare accounts, zones, Workers, D1, R2, and 24h telemetry into Flamingo. */
  async sync(accountId?: string): Promise<SyncResult> {
    if (!isOperator(this.env.CALLER)) {
      throw new Error("Only database owners or organization admins can sync live Cloudflare snapshots.");
    }

    const accountsRes = await cfRequest<CfAccountRaw[]>("/client/v4/accounts?per_page=50");
    if (!accountsRes.ok) {
      return {
        ok: false,
        needsConnection: accountsRes.authFailure,
        message: accountsRes.authFailure
          ? "Connect and approve the 'cloudflare' connection (with automation enabled for server bindings)."
          : `Failed to list Cloudflare accounts: ${accountsRes.message}`,
      };
    }

    const accounts = Array.isArray(accountsRes.data) ? accountsRes.data : [];
    if (accounts.length === 0) {
      return { ok: false, message: "The Cloudflare token returned zero accessible accounts." };
    }

    const requested = typeof accountId === "string" ? accountId.trim() : "";
    const active = (requested ? accounts.find((a) => a.id === requested) : accounts[0]) ?? accounts[0]!;
    const syncedAt = new Date().toISOString();
    const warnings: string[] = [];

    const now = new Date();
    const since = new Date(now.getTime() - 86_400_000).toISOString();
    const gqlBody = {
      query: `query Workers24h($accountTag: String!, $since: Time!, $until: Time!) {
        viewer { accounts(filter: { accountTag: $accountTag }) {
          workersInvocationsAdaptive(limit: 50, filter: { datetime_geq: $since, datetime_leq: $until }) {
            sum { requests errors subrequests }
            dimensions { scriptName }
          }
        } }
      }`,
      variables: { accountTag: active.id, since, until: now.toISOString() },
    };

    const acctEnc = encodeURIComponent(active.id);
    const [zonesRes, workersRes, d1Res, r2Res, gqlRes] = await Promise.all([
      cfRequest<CfZoneRaw[]>(`/client/v4/zones?account.id=${acctEnc}&per_page=50`),
      cfRequest<CfWorkerRaw[]>(`/client/v4/accounts/${acctEnc}/workers/scripts`),
      cfRequest<CfD1Raw[]>(`/client/v4/accounts/${acctEnc}/d1/database?per_page=50`),
      cfRequest<{ buckets?: CfR2Raw[] }>(`/client/v4/accounts/${acctEnc}/r2/buckets`),
      cfRequest<Record<string, unknown>>("/client/v4/graphql", gqlBody),
    ]);

    const zones = zonesRes.ok && Array.isArray(zonesRes.data) ? zonesRes.data : [];
    const workers = workersRes.ok && Array.isArray(workersRes.data) ? workersRes.data : [];
    const d1Databases = d1Res.ok && Array.isArray(d1Res.data) ? d1Res.data : [];
    const r2Buckets = r2Res.ok && Array.isArray(r2Res.data?.buckets) ? r2Res.data.buckets : [];
    if (!zonesRes.ok) warnings.push(`Zones: ${zonesRes.message}`);
    if (!workersRes.ok) warnings.push(`Workers: ${workersRes.message}`);
    if (!d1Res.ok) warnings.push(`D1: ${d1Res.message}`);
    if (!r2Res.ok) warnings.push(`R2: ${r2Res.message}`);

    let analytics24h: { requests: number; errors: number; subrequests: number } | null = null;
    const telemetryRows: Array<{ id: string; data: Record<string, unknown> }> = [];
    if (gqlRes.ok) {
      const viewer = (gqlRes.data?.data as Record<string, unknown> | undefined)?.viewer as Record<string, unknown> | undefined;
      const acctNode = Array.isArray(viewer?.accounts) ? (viewer.accounts[0] as Record<string, unknown> | undefined) : undefined;
      const rows = Array.isArray(acctNode?.workersInvocationsAdaptive)
        ? (acctNode.workersInvocationsAdaptive as Array<{ sum?: { requests?: number; errors?: number; subrequests?: number }; dimensions?: { scriptName?: string } }>)
        : [];
      let requests = 0;
      let errors = 0;
      let subrequests = 0;
      for (const row of rows) {
        const service = row.dimensions?.scriptName || "unknown";
        const r = Number(row.sum?.requests ?? 0);
        const e = Number(row.sum?.errors ?? 0);
        const s = Number(row.sum?.subrequests ?? 0);
        requests += r;
        errors += e;
        subrequests += s;
        telemetryRows.push({
          id: safeDocId("gql", `${active.id}_${service}`),
          data: { accountId: active.id, service, requests: r, errors: e, subrequests: s, source: "analytics-graphql", syncedAt },
        });
      }
      analytics24h = { requests, errors, subrequests };
    } else {
      warnings.push(`Analytics GraphQL: ${gqlRes.message}`);
    }

    await this.#replace("cf_accounts", null, accounts.map((a) => ({
      id: safeDocId("acc", a.id),
      data: { accountId: a.id, name: a.name, type: a.type ?? "standard", createdOn: a.created_on ?? null, syncedAt },
    })));
    if (zonesRes.ok) await this.#replace("cf_zones", active.id, zones.map((z) => ({
      id: safeDocId("zone", z.id),
      data: { accountId: active.id, zoneId: z.id, name: z.name, status: z.status ?? "unknown", paused: Boolean(z.paused), plan: z.plan?.name ?? "Free", nameServers: z.name_servers ?? [], modifiedOn: z.modified_on ?? null, syncedAt },
    })));
    if (workersRes.ok) await this.#replace("cf_workers", active.id, workers.map((w) => ({
      id: safeDocId("wrk", `${active.id}_${w.id}`),
      data: { accountId: active.id, scriptName: w.id, compatibilityDate: w.compatibility_date ?? "—", usageModel: w.usage_model ?? "standard", handlers: w.handlers ?? [], modifiedOn: w.modified_on ?? w.created_on ?? null, syncedAt },
    })));
    if (d1Res.ok) await this.#replace("cf_d1", active.id, d1Databases.map((d) => ({
      id: safeDocId("d1", d.uuid),
      data: { accountId: active.id, uuid: d.uuid, name: d.name, version: d.version ?? "production", numTables: Number(d.num_tables ?? 0), fileSize: Number(d.file_size ?? 0), createdAt: d.created_at ?? null, syncedAt },
    })));
    if (r2Res.ok) await this.#replace("cf_r2", active.id, r2Buckets.map((b) => ({
      id: safeDocId("r2", `${active.id}_${b.name}`),
      data: { accountId: active.id, name: b.name, location: b.location ?? "auto", storageClass: b.storage_class ?? "Standard", creationDate: b.creation_date ?? null, syncedAt },
    })));
    if (gqlRes.ok) await this.#replace("cf_telemetry", active.id, telemetryRows);

    const counts = { accounts: accounts.length, zones: zones.length, workers: workers.length, d1: d1Databases.length, r2: r2Buckets.length };
    const metaPayload = {
      connected: true, demoMode: false, activeAccountId: active.id, activeAccountName: active.name,
      lastSyncedAt: syncedAt, lastSyncedBy: this.env.CALLER.name ?? this.env.CALLER.uid ?? "Operator",
      counts, analytics24h, lastError: warnings.length > 0 ? warnings.join(" · ") : null,
    };
    if (await this.env.DB.get("cf_meta/latest")) await this.env.DB.update("cf_meta/latest", metaPayload);
    else await this.env.DB.create("cf_meta", metaPayload, { id: "latest" });

    return {
      ok: true,
      message: `Synced ${active.name} (${zones.length} zones, ${workers.length} Workers, ${d1Databases.length} D1, ${r2Buckets.length} R2).`,
      accountId: active.id,
      accountName: active.name,
      syncedAt,
      counts: { ...counts, telemetry: telemetryRows.length },
      analytics24h,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async #replace(collection: string, accountId: string | null, nextItems: Array<{ id: string; data: Record<string, unknown> }>): Promise<void> {
    const existing = await queryAll(this.env.DB, collection, accountId ? { accountId: { $eq: accountId } } : undefined);
    const existingIds = new Set(existing.map((r) => r.id));
    const nextIds = new Set(nextItems.map((i) => i.id));
    const ops: FlamingoBatchOperation[] = [
      ...nextItems.map((item): FlamingoBatchOperation =>
        existingIds.has(item.id)
          ? { op: "update", path: `${collection}/${item.id}`, data: item.data }
          : { op: "create", collection, id: item.id, data: item.data }),
      ...existing.filter((rec) => !nextIds.has(rec.id)).map((rec): FlamingoBatchOperation => ({ op: "delete", path: rec.path })),
    ];
    for (let i = 0; i < ops.length; i += 80) await this.env.DB.batch(ops.slice(i, i + 80));
  }
}
