// flamingo:bindings/AWS_OPS: server-side Keyless AWS Ops controller.
// Calls AWS APIs (Lambda, S3, EC2, CloudWatch Alarms, Cost Explorer) via native fetch() routed
// through flamingo:apis/aws (keyless OIDC + SigV4) and caches snapshots in Flamingo.

export interface AwsOpsStatus {
  connected: boolean;
  demoMode: boolean;
  canSync: boolean;
  region: string;
  accountLabel: string;
  lastSyncedAt: string | null;
  lastSyncedBy: string | null;
  monthlySpendUsd: number;
  budgetUsd: number;
  counts: { services: number; healthyServices: number; lambdas: number; buckets: number; instances: number; runningInstances: number };
  lastError: string | null;
}

export interface AwsOpsSummary {
  region: string;
  connected: boolean;
  demoMode: boolean;
  monthlySpendUsd: number;
  lambdaCount: number;
  bucketCount: number;
  instanceCount: number;
  lastSyncedAt: string | null;
}

export interface AwsSyncResult {
  ok: boolean;
  needsConnection?: boolean;
  message: string;
  region?: string;
  syncedAt?: string;
  counts?: { lambdas: number; buckets: number; instances: number; costs: number; alarms: number };
  warnings?: string[];
}

const REGION_RE = /^[a-z]{2}-[a-z]+-\d$/;
const isOperator = (caller: FlamingoCaller): boolean => caller.roles.includes("owner") || caller.roles.includes("admin");
const safeDocId = (prefix: string, raw: string): string => `${prefix}_${raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "item"}`;
const normalizeRegion = (region?: string): string => {
  const trimmed = (region ?? "us-east-1").trim().toLowerCase();
  return REGION_RE.test(trimmed) ? trimmed : "us-east-1";
};
const firstTag = (xml: string, tag: string): string => new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1]?.trim() ?? "";
const matchTags = (xml: string, tag: string): string[] =>
  [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]!.trim());

async function awsFetch(
  url: string,
  init: RequestInit,
): Promise<{ ok: true; text: string } | { ok: false; message: string; authFailure: boolean }> {
  try {
    const headers = new Headers(init.headers);
    headers.set("X-Flamingo-Api", "aws");
    const res = await fetch(url, { ...init, headers });
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      return {
        ok: false,
        message: text.slice(0, 200) || `AWS returned HTTP ${res.status}`,
        authFailure: res.status === 401 || res.status === 403 || res.status === 409,
      };
    }
    return { ok: true, text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message, authFailure: /FORBIDDEN_SCOPE|API_NOT_CONNECTED|needs a current grant|not installed|aws_oidc/i.test(message) };
  }
}

/**
 * An AWS account without a stored key: whether it is connected, a summary of health and spend, and a sync that
 * takes a snapshot of Lambda, S3, EC2, CloudWatch and Cost Explorer.
 */
export default class AwsOps {
  declare private env: BindingEnv;

  /** Return current OIDC sync status, KPI counts, and whether the caller can trigger a live sync. */
  async status(): Promise<AwsOpsStatus> {
    const [meta, lambdas, instances] = await Promise.all([
      this.env.DB.get("aws_meta/latest"),
      this.env.DB.query({ collection: "aws_lambdas", limit: 100 }),
      this.env.DB.query({ collection: "aws_instances", limit: 100 }),
    ]);
    const data = (meta?.data ?? {}) as Record<string, unknown>;
    const counts = (data.counts ?? {}) as Record<string, number>;
    return {
      connected: Boolean(data.connected),
      demoMode: data.demoMode === true || !data.connected,
      canSync: isOperator(this.env.CALLER),
      region: typeof data.region === "string" ? data.region : "us-east-1",
      accountLabel: typeof data.accountLabel === "string" ? data.accountLabel : "AWS Account",
      lastSyncedAt: typeof data.lastSyncedAt === "string" ? data.lastSyncedAt : null,
      lastSyncedBy: typeof data.lastSyncedBy === "string" ? data.lastSyncedBy : null,
      monthlySpendUsd: Number(data.monthlySpendUsd ?? 0),
      budgetUsd: Number(data.budgetUsd ?? 6500),
      counts: {
        services: Number(counts.services ?? 0),
        healthyServices: Number(counts.healthyServices ?? 0),
        lambdas: lambdas.records.length,
        buckets: Number(counts.buckets ?? 0),
        instances: instances.records.length,
        runningInstances: instances.records.filter((r) => r.data.state === "running").length,
      },
      lastError: typeof data.lastError === "string" ? data.lastError : null,
    };
  }

  /** Return a concise summary of cached AWS health and spend for agents or quick checks. */
  async summary(): Promise<AwsOpsSummary> {
    const [st, buckets] = await Promise.all([
      this.status(),
      this.env.DB.query({ collection: "aws_buckets", limit: 100 }),
    ]);
    return {
      region: st.region,
      connected: st.connected,
      demoMode: st.demoMode,
      monthlySpendUsd: st.monthlySpendUsd,
      lambdaCount: st.counts.lambdas,
      bucketCount: buckets.records.length,
      instanceCount: st.counts.instances,
      lastSyncedAt: st.lastSyncedAt,
    };
  }

  /** Sync live AWS Lambda, S3, EC2, CloudWatch Alarms, and Cost Explorer spend snapshots. */
  async sync(region?: string): Promise<AwsSyncResult> {
    if (!isOperator(this.env.CALLER)) {
      throw new Error("Only database owners or organization admins can sync live AWS snapshots.");
    }

    const activeRegion = normalizeRegion(region);
    const syncedAt = new Date().toISOString();
    const now = new Date();
    const monthStart = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const tomorrow = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);

    const [lambdaRes, s3Res, ec2Res, cwRes, ceRes] = await Promise.all([
      awsFetch(`https://lambda.${activeRegion}.amazonaws.com/2015-03-31/functions/?MaxItems=50`, { method: "GET", headers: { Accept: "application/json" } }),
      awsFetch(`https://s3.${activeRegion}.amazonaws.com/`, { method: "GET" }),
      awsFetch(`https://ec2.${activeRegion}.amazonaws.com/`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "Action=DescribeInstances&Version=2016-11-15" }),
      awsFetch(`https://monitoring.${activeRegion}.amazonaws.com/`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "Action=DescribeAlarms&Version=2010-08-01&MaxRecords=50" }),
      awsFetch("https://ce.us-east-1.amazonaws.com/", {
        method: "POST",
        headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": "AWSInsightsIndexService.GetCostAndUsage" },
        body: JSON.stringify({ TimePeriod: { Start: monthStart, End: tomorrow }, Granularity: "MONTHLY", Metrics: ["UnblendedCost"], GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }] }),
      }),
    ]);

    if (!lambdaRes.ok && !s3Res.ok && !ec2Res.ok && !cwRes.ok && !ceRes.ok &&
      (lambdaRes.authFailure || s3Res.authFailure || ec2Res.authFailure)) {
      return {
        ok: false,
        needsConnection: true,
        message: "Connect a keyless AWS IAM Role (OIDC) named 'aws', approve this database's grant, and enable automation for server bindings.",
      };
    }

    const warnings: string[] = [];
    const lambdaItems: Array<{ id: string; data: Record<string, unknown> }> = [];
    if (lambdaRes.ok) {
      const parsed = JSON.parse(lambdaRes.text) as { Functions?: Array<{ FunctionName?: string; Runtime?: string; MemorySize?: number; LastModified?: string }> };
      for (const fn of parsed.Functions ?? []) {
        const name = fn.FunctionName ?? "unnamed";
        lambdaItems.push({
          id: safeDocId("fn", name),
          data: { functionName: name, region: activeRegion, runtime: fn.Runtime ?? "unknown", memoryMb: Number(fn.MemorySize ?? 128), invocations24h: 0, errors24h: 0, p95DurationMs: 0, lastModified: fn.LastModified ?? syncedAt },
        });
      }
    } else warnings.push(`Lambda: ${lambdaRes.message}`);

    const bucketItems: Array<{ id: string; data: Record<string, unknown> }> = [];
    if (s3Res.ok) {
      for (const chunk of s3Res.text.split("<Bucket>").slice(1)) {
        const name = firstTag(chunk, "Name");
        if (name) bucketItems.push({ id: safeDocId("bkt", name), data: { name, region: activeRegion, storageGb: 0, versioning: "Configured", encryption: "SSE-S3", creationDate: firstTag(chunk, "CreationDate") || syncedAt } });
      }
    } else warnings.push(`S3: ${s3Res.message}`);

    const instanceItems: Array<{ id: string; data: Record<string, unknown> }> = [];
    if (ec2Res.ok) {
      for (const block of ec2Res.text.split("<instancesSet>").slice(1)) {
        for (const item of block.split("<item>").slice(1)) {
          const instanceId = firstTag(item, "instanceId");
          if (!instanceId) continue;
          instanceItems.push({
            id: safeDocId("ec2", instanceId),
            data: { instanceId, name: instanceId, instanceType: firstTag(item, "instanceType") || "unknown", region: activeRegion, az: firstTag(firstTag(item, "placement"), "availabilityZone") || activeRegion, state: firstTag(firstTag(item, "instanceState"), "name") || "unknown", cpuAvgPct: 0 },
          });
        }
      }
    } else warnings.push(`EC2: ${ec2Res.message}`);

    const alarmsInAlarm = cwRes.ok ? matchTags(cwRes.text, "StateValue").filter((s) => s === "ALARM").length : 0;
    if (!cwRes.ok) warnings.push(`CloudWatch: ${cwRes.message}`);

    const costItems: Array<{ id: string; data: Record<string, unknown> }> = [];
    let monthlySpendUsd = 0;
    if (ceRes.ok) {
      const parsed = JSON.parse(ceRes.text) as { ResultsByTime?: Array<{ Groups?: Array<{ Keys?: string[]; Metrics?: { UnblendedCost?: { Amount?: string } } }> }> };
      const rows = (parsed.ResultsByTime?.[0]?.Groups ?? [])
        .map((g) => ({ service: g.Keys?.[0] ?? "Other", amount: Number(g.Metrics?.UnblendedCost?.Amount ?? 0) }))
        .filter((r) => Number.isFinite(r.amount) && r.amount > 0)
        .sort((a, b) => b.amount - a.amount)
        .slice(0, 12);
      monthlySpendUsd = rows.reduce((sum, r) => sum + r.amount, 0);
      for (const row of rows) {
        costItems.push({
          id: safeDocId("cost", row.service.toLowerCase()),
          data: { month: monthStart.slice(0, 7), service: row.service, currentUsd: Number(row.amount.toFixed(2)), previousUsd: Number(row.amount.toFixed(2)), changePct: 0, sharePct: monthlySpendUsd > 0 ? Number(((row.amount / monthlySpendUsd) * 100).toFixed(1)) : 0 },
        });
      }
    } else warnings.push(`Cost Explorer: ${ceRes.message}`);

    const serviceItems = [
      { id: "svc_lambda", data: { service: "AWS Lambda", component: `${lambdaItems.length} functions in ${activeRegion}`, region: activeRegion, status: lambdaRes.ok ? "healthy" : "degraded", alarmsInAlarm: 0, p95LatencyMs: 0, availabilityPct: lambdaRes.ok ? 100 : 0, updatedAt: syncedAt } },
      { id: "svc_s3", data: { service: "Amazon S3", component: `${bucketItems.length} buckets discovered`, region: activeRegion, status: s3Res.ok ? "healthy" : "degraded", alarmsInAlarm: 0, p95LatencyMs: 0, availabilityPct: s3Res.ok ? 100 : 0, updatedAt: syncedAt } },
      { id: "svc_ec2", data: { service: "Amazon EC2", component: `${instanceItems.length} instances in ${activeRegion}`, region: activeRegion, status: ec2Res.ok ? "healthy" : "degraded", alarmsInAlarm: 0, p95LatencyMs: 0, availabilityPct: ec2Res.ok ? 100 : 0, updatedAt: syncedAt } },
      { id: "svc_cloudwatch", data: { service: "Amazon CloudWatch", component: alarmsInAlarm > 0 ? `${alarmsInAlarm} alarm(s) active` : "All alarms OK", region: activeRegion, status: cwRes.ok && alarmsInAlarm === 0 ? "healthy" : "degraded", alarmsInAlarm, p95LatencyMs: 0, availabilityPct: cwRes.ok ? 100 : 0, updatedAt: syncedAt } },
      { id: "svc_cost_explorer", data: { service: "AWS Cost Explorer", component: `MTD spend $${monthlySpendUsd.toFixed(2)}`, region: "us-east-1", status: ceRes.ok ? "healthy" : "degraded", alarmsInAlarm: 0, p95LatencyMs: 0, availabilityPct: ceRes.ok ? 100 : 0, updatedAt: syncedAt } },
    ];

    await this.#replace("aws_services", serviceItems);
    await this.#replace("aws_lambdas", lambdaItems);
    await this.#replace("aws_buckets", bucketItems);
    await this.#replace("aws_instances", instanceItems);
    if (costItems.length > 0) await this.#replace("aws_costs", costItems);

    const metaPayload = {
      connected: true, demoMode: false, region: activeRegion, accountLabel: `AWS ${activeRegion} (OIDC)`,
      lastSyncedAt: syncedAt, lastSyncedBy: this.env.CALLER.name ?? this.env.CALLER.uid ?? "Operator",
      monthlySpendUsd: Number(monthlySpendUsd.toFixed(2)), budgetUsd: 6500, spendDeltaPct: 0,
      lambdaInvocations24h: 0, lambdaErrors24h: 0,
      counts: {
        services: serviceItems.length,
        healthyServices: serviceItems.filter((s) => s.data.status === "healthy").length,
        lambdas: lambdaItems.length,
        buckets: bucketItems.length,
        instances: instanceItems.length,
        runningInstances: instanceItems.filter((i) => i.data.state === "running").length,
      },
      lastError: warnings.length > 0 ? warnings.join(" · ") : null,
    };
    if (await this.env.DB.get("aws_meta/latest")) await this.env.DB.update("aws_meta/latest", metaPayload);
    else await this.env.DB.create("aws_meta", metaPayload, { id: "latest" });

    return {
      ok: true,
      message: `Synced AWS (${activeRegion}): ${lambdaItems.length} Lambdas, ${bucketItems.length} S3 buckets, ${instanceItems.length} EC2 instances.`,
      region: activeRegion,
      syncedAt,
      counts: { lambdas: lambdaItems.length, buckets: bucketItems.length, instances: instanceItems.length, costs: costItems.length, alarms: alarmsInAlarm },
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async #replace(collection: string, nextItems: Array<{ id: string; data: Record<string, unknown> }>): Promise<void> {
    const existing = await this.env.DB.query({ collection, limit: 100 });
    const existingIds = new Set(existing.records.map((r) => r.id));
    const nextIds = new Set(nextItems.map((item) => item.id));
    const ops: FlamingoBatchOperation[] = [
      ...nextItems.map((item): FlamingoBatchOperation =>
        existingIds.has(item.id)
          ? { op: "update", path: `${collection}/${item.id}`, data: item.data }
          : { op: "create", collection, id: item.id, data: item.data }),
      ...existing.records.filter((rec) => !nextIds.has(rec.id)).map((rec): FlamingoBatchOperation => ({ op: "delete", path: rec.path })),
    ];
    for (let i = 0; i < ops.length; i += 80) await this.env.DB.batch(ops.slice(i, i + 80));
  }
}
