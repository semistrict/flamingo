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

function isOperator(caller: FlamingoCaller): boolean {
  return caller.roles.includes("owner") || caller.roles.includes("admin");
}

function safeDocId(prefix: string, raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  return `${prefix}_${cleaned || "item"}`;
}

async function cfGet<T>(path: string): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string; authFailure: boolean }> {
  let res: Response;
  try {
    res = await fetch(`${CF_BASE}${path}`, {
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

async function cfPost<T>(path: string, body: unknown): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }> {
  try {
    const res = await fetch(`${CF_BASE}${path}`, {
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

/** Cloudflare Ops binding: syncs live Cloudflare inventory and telemetry into Flamingo collections. */
export default class CloudflareOps {
  declare private env: BindingEnv;

  /** Return the current sync metadata, counts, and whether the caller can trigger a sync. */
  async status(): Promise<OpsStatus> {
    const meta = await this.env.DB.get("cf_meta/latest");
    const data = (meta?.data ?? {}) as Record<string, unknown>;
    const counts = (data.counts ?? {}) as Record<string, number>;
    const analytics = (data.analytics24h ?? null) as OpsStatus["analytics24h"];
    return {
      connected: Boolean(data.connected),
      canSync: isOperator(this.env.CALLER),
      lastSyncedAt: typeof data.lastSyncedAt === "string" ? data.lastSyncedAt : null,
      lastSyncedBy: typeof data.lastSyncedBy === "string" ? data.lastSyncedBy : null,
      activeAccountId: typeof data.activeAccountId === "string" ? data.activeAccountId : null,
      activeAccountName: typeof data.activeAccountName === "string" ? data.activeAccountName : null,
      counts: {
        accounts: Number(counts.accounts ?? 0),
        zones: Number(counts.zones ?? 0),
        workers: Number(counts.workers ?? 0),
        d1: Number(counts.d1 ?? 0),
        r2: Number(counts.r2 ?? 0),
      },
      analytics24h: analytics,
      lastError: typeof data.lastError === "string" ? data.lastError : null,
    };
  }

  /** Return a compact summary of cached inventory for an account. */
  async summary(accountId?: string): Promise<AccountSummary | null> {
    const status = await this.status();
    const targetId = accountId || status.activeAccountId;
    if (!targetId) return null;
    const [account, zones, workers, d1, r2] = await Promise.all([
      this.env.DB.get(`cf_accounts/${safeDocId("acc", targetId)}`),
      this.env.DB.query({ collection: "cf_zones", where: { accountId: { $eq: targetId } }, limit: 200 }),
      this.env.DB.query({ collection: "cf_workers", where: { accountId: { $eq: targetId } }, limit: 200 }),
      this.env.DB.query({ collection: "cf_d1", where: { accountId: { $eq: targetId } }, limit: 200 }),
      this.env.DB.query({ collection: "cf_r2", where: { accountId: { $eq: targetId } }, limit: 200 }),
    ]);
    return {
      accountId: targetId,
      name: String(account?.data?.name ?? targetId),
      zones: zones.records.length,
      workers: workers.records.length,
      d1: d1.records.length,
      r2: r2.records.length,
      syncedAt: status.lastSyncedAt,
    };
  }

  /**
   * Fetch live accounts, zones, Workers, D1 databases, R2 buckets, Observability, and 24h Analytics
   * from Cloudflare and persist normalized snapshots into Flamingo collections.
   */
  async sync(accountId?: string): Promise<SyncResult> {
    if (!isOperator(this.env.CALLER)) {
      throw new Error("Only database owners or organization admins can sync live Cloudflare snapshots.");
    }

    const accountsRes = await cfGet<CfAccountRaw[]>("/client/v4/accounts?per_page=50");
    if (!accountsRes.ok) {
      if (accountsRes.authFailure) {
        return {
          ok: false,
          needsConnection: true,
          message: "Connect and approve the 'cloudflare' organization connection in Settings -> Connections (with automation enabled for server bindings).",
        };
      }
      return {
        ok: false,
        message: `Failed to list Cloudflare accounts: ${accountsRes.message}`,
      };
    }

    const accounts = Array.isArray(accountsRes.data) ? accountsRes.data : [];
    if (accounts.length === 0) {
      return {
        ok: false,
        message: "The Cloudflare token returned zero accessible accounts. Check its account read permissions.",
      };
    }

    const active = (accountId ? accounts.find((a) => a.id === accountId) : accounts[0]) ?? accounts[0]!;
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
      cfGet<CfZoneRaw[]>(`/client/v4/zones?account.id=${encodeURIComponent(active.id)}&per_page=50`),
      cfGet<CfWorkerRaw[]>(`/client/v4/accounts/${encodeURIComponent(active.id)}/workers/scripts`),
      cfGet<CfD1Raw[]>(`/client/v4/accounts/${encodeURIComponent(active.id)}/d1/database?per_page=50`),
      cfGet<{ buckets?: CfR2Raw[] }>(`/client/v4/accounts/${encodeURIComponent(active.id)}/r2/buckets`),
      cfPost<Record<string, unknown>>("/client/v4/graphql", graphqlQuery),
      cfPost<Record<string, unknown>>(
        `/client/v4/accounts/${encodeURIComponent(active.id)}/workers/observability/telemetry/query`,
        telemetryQuery,
      ),
    ]);

    const zones = zonesRes.ok && Array.isArray(zonesRes.data) ? zonesRes.data : [];
    if (!zonesRes.ok) warnings.push(`Zones: ${zonesRes.message}`);

    const workers = workersRes.ok && Array.isArray(workersRes.data) ? workersRes.data : [];
    if (!workersRes.ok) warnings.push(`Workers: ${workersRes.message}`);

    const d1Databases = d1Res.ok && Array.isArray(d1Res.data) ? d1Res.data : [];
    if (!d1Res.ok) warnings.push(`D1: ${d1Res.message}`);

    const r2Buckets = r2Res.ok && Array.isArray(r2Res.data?.buckets) ? r2Res.data.buckets : [];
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
      const viewer = (gqlRes.data?.data as Record<string, unknown> | undefined)?.viewer as Record<string, unknown> | undefined;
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
        const requests = Number(row.sum?.requests ?? 0);
        const errors = Number(row.sum?.errors ?? 0);
        const subrequests = Number(row.sum?.subrequests ?? 0);
        totalRequests += requests;
        totalErrors += errors;
        totalSubrequests += subrequests;
        const scriptName = row.dimensions?.scriptName || "unknown";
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

    await this._replaceCollection("cf_accounts", null, accounts.map((a) => ({
      id: safeDocId("acc", a.id),
      data: {
        accountId: a.id,
        name: a.name,
        type: a.type ?? "standard",
        createdOn: a.created_on ?? null,
        syncedAt,
      },
    })));

    await this._replaceCollection("cf_zones", active.id, zones.map((z) => ({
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
    })));

    await this._replaceCollection("cf_workers", active.id, workers.map((w) => ({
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
    })));

    await this._replaceCollection("cf_d1", active.id, d1Databases.map((d) => ({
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
    })));

    await this._replaceCollection("cf_r2", active.id, r2Buckets.map((b) => ({
      id: safeDocId("r2", `${active.id}_${b.name}`),
      data: {
        accountId: active.id,
        name: b.name,
        location: b.location ?? "auto",
        storageClass: b.storage_class ?? "Standard",
        creationDate: b.creation_date ?? null,
        syncedAt,
      },
    })));

    await this._replaceCollection("cf_telemetry", active.id, telemetryRows.map((row) => ({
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
    })));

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

  async _replaceCollection(
    collection: string,
    accountId: string | null,
    nextItems: Array<{ id: string; data: Record<string, unknown> }>,
  ): Promise<void> {
    const existing = await this.env.DB.query({
      collection,
      ...(accountId ? { where: { accountId: { $eq: accountId } } } : {}),
      limit: 500,
    });
    const existingIds = new Set(existing.records.map((r) => r.id));
    const nextIds = new Set(nextItems.map((item) => item.id));

    const ops: Array<
      | { op: "create"; collection: string; id: string; data: Record<string, unknown> }
      | { op: "update"; path: string; patch: Record<string, unknown> }
      | { op: "delete"; path: string }
    > = [];

    for (const item of nextItems) {
      if (existingIds.has(item.id)) {
        ops.push({ op: "update", path: `${collection}/${item.id}`, patch: item.data });
      } else {
        ops.push({ op: "create", collection, id: item.id, data: item.data });
      }
    }
    for (const record of existing.records) {
      if (!nextIds.has(record.id)) {
        ops.push({ op: "delete", path: record.path });
      }
    }

    for (let i = 0; i < ops.length; i += 80) {
      await this.env.DB.batch(ops.slice(i, i + 80));
    }
  }
}
