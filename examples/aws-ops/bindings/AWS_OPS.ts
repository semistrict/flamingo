// flamingo:bindings/AWS_OPS: server-side Keyless AWS Ops controller.
//
// Calls AWS APIs (Lambda, S3, EC2, CloudWatch Metrics, Cost Explorer) through the organization's
// keyless `aws_oidc` connection. Flamingo mints a short-lived workload OIDC JWT, exchanges it with
// AWS STS AssumeRoleWithWebIdentity, and signs every request with SigV4 — zero static AWS keys.
import { RpcTarget } from "cloudflare:workers";

export interface LambdaSummary {
  functionName: string;
  region: string;
  runtime: string;
  memoryMb: number;
  invocations24h: number;
  errors24h: number;
  p95DurationMs: number;
  lastModified: string | null;
}

/** Scoped capability for a single approved AWS Lambda function. */
export class LambdaHandle extends RpcTarget {
  #env: BindingEnv;
  #functionName: string;
  #apiId: string;

  constructor(env: BindingEnv, functionName: string, apiId?: string) {
    super();
    this.#env = env;
    this.#functionName = functionName;
    this.#apiId = apiId ?? "aws";
  }

  /** The approved Lambda function name this capability is bound to. */
  get functionName(): string {
    return this.#functionName;
  }

  /** Return the cached snapshot record for this Lambda function, or null if not yet synced. */
  async get(): Promise<FlamingoRecord | null> {
    await this.#env.APIS.open(this.#apiId).assertAllowed("lambda_function", this.#functionName);
    const bySafeId = await this.#env.DB.get(`aws_lambdas/${safeDocId("fn", this.#functionName)}`);
    if (bySafeId) {
      const name = (bySafeId.data as Record<string, unknown>).functionName;
      if (name === undefined || name === this.#functionName) return bySafeId;
    }
    const { records } = await this.#env.DB.query({ collection: "aws_lambdas", limit: 100 });
    return (
      records.find((r) => {
        const name = (r.data as Record<string, unknown>).functionName;
        return name === this.#functionName || r.id === this.#functionName;
      }) ?? null
    );
  }

  /** Return a concise summary for this Lambda function, or null if not yet synced. */
  async summary(): Promise<LambdaSummary | null> {
    const record = await this.get();
    if (!record) return null;
    const data = record.data as Record<string, unknown>;
    return {
      functionName: typeof data.functionName === "string" ? data.functionName : this.#functionName,
      region: typeof data.region === "string" ? data.region : "us-east-1",
      runtime: typeof data.runtime === "string" ? data.runtime : "unknown",
      memoryMb: Number(data.memoryMb ?? 0),
      invocations24h: Number(data.invocations24h ?? 0),
      errors24h: Number(data.errors24h ?? 0),
      p95DurationMs: Number(data.p95DurationMs ?? 0),
      lastModified: typeof data.lastModified === "string" ? data.lastModified : null,
    };
  }
}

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
  counts: {
    services: number;
    healthyServices: number;
    lambdas: number;
    buckets: number;
    instances: number;
    runningInstances: number;
  };
  lastError: string | null;
}

export interface AwsSyncResult {
  ok: boolean;
  needsConnection?: boolean;
  message: string;
  region?: string;
  syncedAt?: string;
  counts?: {
    lambdas: number;
    buckets: number;
    instances: number;
    costs: number;
    alarms: number;
  };
  warnings?: string[];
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

const REGION_RE = /^[a-z]{2}-[a-z]+-\d$/;

function isOperator(caller: FlamingoCaller): boolean {
  return caller.roles.includes("owner") || caller.roles.includes("admin");
}

function forbiddenScope(message: string): Error {
  const err = new Error(message) as Error & { code: string; details: Record<string, unknown>; hint: string };
  err.name = "FlamingoError";
  err.code = "FORBIDDEN_SCOPE";
  err.details = {};
  err.hint = "Connect and approve the organization AWS connection before retrying.";
  return err;
}

function safeDocId(prefix: string, raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  return `${prefix}_${cleaned || "item"}`;
}

function normalizeRegion(region?: string): string {
  const trimmed = (region ?? "us-east-1").trim().toLowerCase();
  return REGION_RE.test(trimmed) ? trimmed : "us-east-1";
}

function matchTags(xml: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    out.push(m[1]!.trim());
  }
  return out;
}

function firstTag(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? m[1]!.trim() : "";
}

async function awsFetch(
  url: string,
  init: RequestInit,
): Promise<{ ok: true; text: string } | { ok: false; status: number; message: string; authFailure: boolean }> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const authFailure = /FORBIDDEN_SCOPE|API_NOT_CONNECTED|needs a current grant|not installed|aws_oidc/i.test(msg);
    return { ok: false, status: authFailure ? 403 : 0, message: msg, authFailure };
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const authFailure = res.status === 401 || res.status === 403 || res.status === 409;
    return { ok: false, status: res.status, message: text.slice(0, 200) || `AWS returned HTTP ${res.status}`, authFailure };
  }
  return { ok: true, text };
}

/** Keyless AWS Ops binding: reads AWS APIs over org OIDC and caches live snapshots in Flamingo. */
export default class AwsOps {
  declare private env: BindingEnv;

  /** Return current OIDC sync status, KPI counts, and whether the caller can trigger a live sync. */
  async status(): Promise<AwsOpsStatus> {
    const meta = await this.env.DB.get("aws_meta/latest");
    const data = (meta?.data ?? {}) as Record<string, unknown>;
    const counts = (data.counts ?? {}) as Record<string, number>;
    const demoMode = data.demoMode === true || !data.connected;
    const [lambdas, instances, allowedLambdas, allowedInstances] = await Promise.all([
      this.env.DB.query({ collection: "aws_lambdas", limit: 100 }),
      this.env.DB.query({ collection: "aws_instances", limit: 100 }),
      this._allowedFor(["aws_lambda", "aws"], "lambda_function", "caller", { allowDemoSample: demoMode }),
      this._allowedFor(["aws_ec2", "aws"], "ec2_instance", "caller", { allowDemoSample: demoMode }),
    ]);
    const visibleLambdas = allowedLambdas
      ? lambdas.records.filter((r) => {
          const fnName = typeof r.data.functionName === "string" ? r.data.functionName : r.id;
          return allowedLambdas.has(fnName) || allowedLambdas.has(r.id);
        })
      : lambdas.records;
    const visibleInstances = allowedInstances
      ? instances.records.filter((r) => {
          const instId = typeof r.data.instanceId === "string" ? r.data.instanceId : r.id;
          return allowedInstances.has(instId) || allowedInstances.has(r.id);
        })
      : instances.records;
    const runningInstances = visibleInstances.filter((r) => r.data.state === "running").length;
    return {
      connected: Boolean(data.connected),
      demoMode,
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
        lambdas: visibleLambdas.length,
        buckets: Number(counts.buckets ?? 0),
        instances: visibleInstances.length,
        runningInstances,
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

  /**
   * Hand out a scoped capability for a single AWS Lambda function after enforcing the caller's
   * approved `lambda_function` grants on `aws_lambda` (or `aws`).
   */
  async openLambda(functionName: string, apiId?: string): Promise<LambdaHandle> {
    if (typeof functionName !== "string" || !functionName.trim()) {
      throw new Error("openLambda() requires a non-empty Lambda function name.");
    }
    const target = functionName.trim();
    const resolvedApiId = await this._assertLambdaAllowed(target, apiId);
    return new LambdaHandle(this.env, target, resolvedApiId);
  }

  /**
   * Gatekeeper resource discovery for `<flamingo-access-modal>` and hosted pages.
   * Lists selectable AWS Lambda functions (`"lambda_function"`) or EC2 instances
   * (`"ec2_instance"`) from the cached snapshot collections, filtered by the caller's grants.
   */
  async listResources(kind: string): Promise<Array<{ id: string; label: string; subtitle?: string }>> {
    if (kind !== "lambda_function" && kind !== "ec2_instance") return [];
    const meta = await this.env.DB.get("aws_meta/latest");
    const metaData = (meta?.data ?? {}) as Record<string, unknown>;
    const demoMode = metaData.demoMode === true || !metaData.connected;
    if (kind === "lambda_function") {
      const [{ records }, allowed] = await Promise.all([
        this.env.DB.query({ collection: "aws_lambdas", limit: 100 }),
        this._allowedFor(["aws_lambda", "aws"], "lambda_function", "caller", { allowDemoSample: demoMode }),
      ]);
      return records
        .map((record) => {
          const data = record.data as Record<string, unknown>;
          const id =
            typeof data.functionName === "string" && data.functionName.trim()
              ? data.functionName.trim()
              : record.id;
          const runtime = typeof data.runtime === "string" && data.runtime.trim() ? data.runtime.trim() : "unknown";
          const memoryMb = Number(data.memoryMb ?? 0);
          const subtitle = Number.isFinite(memoryMb) && memoryMb > 0 ? `${runtime} · ${memoryMb} MB` : runtime;
          return { id, label: id, subtitle };
        })
        .filter((item) => !allowed || allowed.has(item.id))
        .sort((a, b) => a.label.localeCompare(b.label));
    }
    const [{ records }, allowed] = await Promise.all([
      this.env.DB.query({ collection: "aws_instances", limit: 100 }),
      this._allowedFor(["aws_ec2", "aws"], "ec2_instance", "caller", { allowDemoSample: demoMode }),
    ]);
    return records
      .map((record) => {
        const data = record.data as Record<string, unknown>;
        const id =
          typeof data.instanceId === "string" && data.instanceId.trim()
            ? data.instanceId.trim()
            : record.id;
        const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : id;
        const label = name !== id ? `${name} (${id})` : id;
        const state = typeof data.state === "string" && data.state.trim() ? data.state.trim() : "unknown";
        const instanceType =
          typeof data.instanceType === "string" && data.instanceType.trim() ? data.instanceType.trim() : "unknown";
        return { id, label, subtitle: `${state} · ${instanceType}` };
      })
      .filter((item) => !allowed || allowed.has(item.id))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  /**
   * Sync live AWS Lambda, S3, EC2, CloudWatch Alarms, and Cost Explorer spend snapshots using the
   * organization's keyless `aws_oidc` connection (zero static IAM keys).
   */
  async sync(region?: string): Promise<AwsSyncResult> {
    if (!isOperator(this.env.CALLER)) {
      throw new Error("Only database owners or organization admins can sync live AWS snapshots.");
    }

    const activeRegion = normalizeRegion(region);
    const syncedAt = new Date().toISOString();
    const now = new Date();
    const monthStart = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const tomorrow = new Date(now.getTime() + 86_400_000).toISOString().slice(0, 10);

    // Sync writes shared inventory collections using the organization grant ceiling (never one
    // operator's personal viewer narrowing), and fails closed if the AWS connection is not ready.
    const [allowedLambdas, allowedInstances] = await Promise.all([
      this._allowedFor(["aws_lambda", "aws"], "lambda_function", "org", { requireReady: true }),
      this._allowedFor(["aws_ec2", "aws"], "ec2_instance", "org", { requireReady: true }),
    ]);

    const [lambdaRes, s3Res, ec2Res, cwRes, ceRes] = await Promise.all([
      awsFetch(`https://lambda.${activeRegion}.amazonaws.com/2015-03-31/functions/?MaxItems=50`, {
        method: "GET",
        headers: { Accept: "application/json" },
      }),
      awsFetch(`https://s3.${activeRegion}.amazonaws.com/`, {
        method: "GET",
      }),
      awsFetch(`https://ec2.${activeRegion}.amazonaws.com/`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "Action=DescribeInstances&Version=2016-11-15",
      }),
      awsFetch(`https://monitoring.${activeRegion}.amazonaws.com/`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "Action=DescribeAlarms&Version=2010-08-01&MaxRecords=50",
      }),
      awsFetch("https://ce.us-east-1.amazonaws.com/", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-amz-json-1.1",
          "X-Amz-Target": "AWSInsightsIndexService.GetCostAndUsage",
        },
        body: JSON.stringify({
          TimePeriod: { Start: monthStart, End: tomorrow },
          Granularity: "MONTHLY",
          Metrics: ["UnblendedCost"],
          GroupBy: [{ Type: "DIMENSION", Key: "SERVICE" }],
        }),
      }),
    ]);

    const allFailedAuth =
      !lambdaRes.ok &&
      !s3Res.ok &&
      !ec2Res.ok &&
      !cwRes.ok &&
      !ceRes.ok &&
      (lambdaRes.authFailure || s3Res.authFailure || ec2Res.authFailure);

    if (allFailedAuth) {
      return {
        ok: false,
        needsConnection: true,
        message:
          "Connect a keyless AWS IAM Role (OIDC) named 'aws' in Settings -> Connections, approve this database's request, and enable automation for server bindings.",
      };
    }

    const warnings: string[] = [];

    // 1. Parse Lambda functions
    const lambdaItems: Array<{ id: string; data: Record<string, unknown> }> = [];
    if (lambdaRes.ok) {
      const parsed = JSON.parse(lambdaRes.text) as {
        Functions?: Array<{
          FunctionName?: string;
          Runtime?: string;
          MemorySize?: number;
          LastModified?: string;
        }>;
      };
      for (const fn of parsed.Functions ?? []) {
        const name = fn.FunctionName ?? "unnamed";
        if (allowedLambdas && !allowedLambdas.has(name)) continue;
        lambdaItems.push({
          id: safeDocId("fn", name),
          data: {
            functionName: name,
            region: activeRegion,
            runtime: fn.Runtime ?? "unknown",
            memoryMb: Number(fn.MemorySize ?? 128),
            invocations24h: 0,
            errors24h: 0,
            p95DurationMs: 0,
            lastModified: fn.LastModified ?? syncedAt,
          },
        });
      }
    } else {
      warnings.push(`Lambda: ${lambdaRes.message}`);
    }

    // 2. Parse S3 buckets (ListAllMyBucketsResult XML)
    const bucketItems: Array<{ id: string; data: Record<string, unknown> }> = [];
    if (s3Res.ok) {
      const chunks = s3Res.text.split("<Bucket>").slice(1);
      for (const chunk of chunks) {
        const name = firstTag(chunk, "Name");
        if (!name) continue;
        bucketItems.push({
          id: safeDocId("bkt", name),
          data: {
            name,
            region: activeRegion,
            storageGb: 0,
            versioning: "Configured",
            encryption: "SSE-S3",
            creationDate: firstTag(chunk, "CreationDate") || syncedAt,
          },
        });
      }
    } else {
      warnings.push(`S3: ${s3Res.message}`);
    }

    // 3. Parse EC2 instances (DescribeInstancesResponse XML)
    const instanceItems: Array<{ id: string; data: Record<string, unknown> }> = [];
    if (ec2Res.ok) {
      const chunks = ec2Res.text.split("<instancesSet>").slice(1);
      for (const block of chunks) {
        const items = block.split("<item>").slice(1);
        for (const item of items) {
          const instanceId = firstTag(item, "instanceId");
          if (!instanceId) continue;
          if (allowedInstances && !allowedInstances.has(instanceId)) continue;
          const instanceType = firstTag(item, "instanceType") || "unknown";
          const state = firstTag(firstTag(item, "instanceState"), "name") || "unknown";
          const az = firstTag(firstTag(item, "placement"), "availabilityZone") || activeRegion;
          instanceItems.push({
            id: safeDocId("ec2", instanceId),
            data: {
              instanceId,
              name: instanceId,
              instanceType,
              region: activeRegion,
              az,
              state,
              cpuAvgPct: 0,
            },
          });
        }
      }
    } else {
      warnings.push(`EC2: ${ec2Res.message}`);
    }

    // 4. Parse CloudWatch alarms
    let alarmsInAlarm = 0;
    if (cwRes.ok) {
      const states = matchTags(cwRes.text, "StateValue");
      alarmsInAlarm = states.filter((s) => s === "ALARM").length;
    } else {
      warnings.push(`CloudWatch: ${cwRes.message}`);
    }

    // 5. Parse Cost Explorer spend by service
    const costItems: Array<{ id: string; data: Record<string, unknown> }> = [];
    let monthlySpendUsd = 0;
    if (ceRes.ok) {
      const parsed = JSON.parse(ceRes.text) as {
        ResultsByTime?: Array<{
          Groups?: Array<{ Keys?: string[]; Metrics?: { UnblendedCost?: { Amount?: string } } }>;
        }>;
      };
      const groups = parsed.ResultsByTime?.[0]?.Groups ?? [];
      const rows = groups
        .map((g) => ({
          service: g.Keys?.[0] ?? "Other",
          amount: Number(g.Metrics?.UnblendedCost?.Amount ?? 0),
        }))
        .filter((r) => Number.isFinite(r.amount) && r.amount > 0)
        .sort((a, b) => b.amount - a.amount)
        .slice(0, 12);
      monthlySpendUsd = rows.reduce((sum, r) => sum + r.amount, 0);
      for (const row of rows) {
        costItems.push({
          id: safeDocId("cost", row.service.toLowerCase()),
          data: {
            month: monthStart.slice(0, 7),
            service: row.service,
            currentUsd: Number(row.amount.toFixed(2)),
            previousUsd: Number(row.amount.toFixed(2)),
            changePct: 0,
            sharePct: monthlySpendUsd > 0 ? Number(((row.amount / monthlySpendUsd) * 100).toFixed(1)) : 0,
          },
        });
      }
    } else {
      warnings.push(`Cost Explorer: ${ceRes.message}`);
    }

    const serviceItems = [
      {
        id: "svc_lambda",
        data: {
          service: "AWS Lambda",
          component: `${lambdaItems.length} functions in ${activeRegion}`,
          region: activeRegion,
          status: lambdaRes.ok ? "healthy" : "degraded",
          alarmsInAlarm: 0,
          p95LatencyMs: 0,
          availabilityPct: lambdaRes.ok ? 100 : 0,
          updatedAt: syncedAt,
        },
      },
      {
        id: "svc_s3",
        data: {
          service: "Amazon S3",
          component: `${bucketItems.length} buckets discovered`,
          region: activeRegion,
          status: s3Res.ok ? "healthy" : "degraded",
          alarmsInAlarm: 0,
          p95LatencyMs: 0,
          availabilityPct: s3Res.ok ? 100 : 0,
          updatedAt: syncedAt,
        },
      },
      {
        id: "svc_ec2",
        data: {
          service: "Amazon EC2",
          component: `${instanceItems.length} instances in ${activeRegion}`,
          region: activeRegion,
          status: ec2Res.ok ? "healthy" : "degraded",
          alarmsInAlarm: 0,
          p95LatencyMs: 0,
          availabilityPct: ec2Res.ok ? 100 : 0,
          updatedAt: syncedAt,
        },
      },
      {
        id: "svc_cloudwatch",
        data: {
          service: "Amazon CloudWatch",
          component: alarmsInAlarm > 0 ? `${alarmsInAlarm} alarm(s) active` : "All alarms OK",
          region: activeRegion,
          status: cwRes.ok && alarmsInAlarm === 0 ? "healthy" : "degraded",
          alarmsInAlarm,
          p95LatencyMs: 0,
          availabilityPct: cwRes.ok ? 100 : 0,
          updatedAt: syncedAt,
        },
      },
      {
        id: "svc_cost_explorer",
        data: {
          service: "AWS Cost Explorer",
          component: `MTD spend $${monthlySpendUsd.toFixed(2)}`,
          region: "us-east-1",
          status: ceRes.ok ? "healthy" : "degraded",
          alarmsInAlarm: 0,
          p95LatencyMs: 0,
          availabilityPct: ceRes.ok ? 100 : 0,
          updatedAt: syncedAt,
        },
      },
    ];

    await this._replaceCollection("aws_services", serviceItems);
    await this._replaceCollection("aws_lambdas", lambdaItems);
    await this._replaceCollection("aws_buckets", bucketItems);
    await this._replaceCollection("aws_instances", instanceItems);
    if (costItems.length > 0) {
      await this._replaceCollection("aws_costs", costItems);
    }

    const healthyServices = serviceItems.filter((s) => s.data.status === "healthy").length;
    const runningInstances = instanceItems.filter((i) => i.data.state === "running").length;

    const metaPayload = {
      connected: true,
      demoMode: false,
      region: activeRegion,
      accountLabel: `AWS ${activeRegion} (OIDC)`,
      lastSyncedAt: syncedAt,
      lastSyncedBy: this.env.CALLER.name ?? this.env.CALLER.uid ?? "Operator",
      monthlySpendUsd: Number(monthlySpendUsd.toFixed(2)),
      budgetUsd: 6500,
      spendDeltaPct: 0,
      lambdaInvocations24h: 0,
      lambdaErrors24h: 0,
      counts: {
        services: serviceItems.length,
        healthyServices,
        lambdas: lambdaItems.length,
        buckets: bucketItems.length,
        instances: instanceItems.length,
        runningInstances,
      },
      lastError: warnings.length > 0 ? warnings.join(" · ") : null,
    };

    const existingMeta = await this.env.DB.get("aws_meta/latest");
    if (existingMeta) {
      await this.env.DB.update("aws_meta/latest", metaPayload);
    } else {
      await this.env.DB.create("aws_meta", metaPayload, { id: "latest" });
    }

    return {
      ok: true,
      message: `Synced AWS (${activeRegion}): ${lambdaItems.length} Lambdas, ${bucketItems.length} S3 buckets, ${instanceItems.length} EC2 instances.`,
      region: activeRegion,
      syncedAt,
      counts: {
        lambdas: lambdaItems.length,
        buckets: bucketItems.length,
        instances: instanceItems.length,
        costs: costItems.length,
        alarms: alarmsInAlarm,
      },
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async _assertLambdaAllowed(target: string, apiId?: string): Promise<string> {
    if (apiId !== undefined) {
      await this.env.APIS.open(apiId).assertAllowed("lambda_function", target);
      return apiId;
    }
    try {
      await this.env.APIS.open("aws_lambda").assertAllowed("lambda_function", target);
      return "aws_lambda";
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code !== "NOT_FOUND") throw err;
      await this.env.APIS.open("aws").assertAllowed("lambda_function", target);
      return "aws";
    }
  }

  async _allowedResourceIds(
    apiId: string,
    kind: string,
    scope: "org" | "caller",
  ): Promise<{ state: FlamingoApiGrantState; ids: Set<string> | null }> {
    const api = this.env.APIS.open(apiId);
    const state = await api.state();
    if (state !== "ready") {
      return { state, ids: new Set<string>() };
    }
    const grants = await api.grants({ kind, scope });
    if (grants.length === 0) {
      return { state, ids: null };
    }
    return { state, ids: new Set(grants.map((g) => g.id)) };
  }

  async _allowedFor(
    apiIds: readonly string[],
    kind: string,
    scope: "org" | "caller",
    options?: { requireReady?: boolean; allowDemoSample?: boolean },
  ): Promise<Set<string> | null> {
    for (const apiId of apiIds) {
      try {
        const resolved = await this._allowedResourceIds(apiId, kind, scope);
        if (resolved.state === "ready") return resolved.ids;
        if (options?.requireReady) {
          throw forbiddenScope(`API '${apiId}' is not ready (state '${resolved.state}') for ${kind} access.`);
        }
        if (options?.allowDemoSample) return null;
        return new Set<string>();
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === "NOT_FOUND") continue;
        throw err;
      }
    }
    if (options?.requireReady) {
      throw forbiddenScope(`None of the AWS APIs (${apiIds.join(", ")}) are installed for ${kind} access.`);
    }
    if (options?.allowDemoSample) return null;
    return new Set<string>();
  }

  async _replaceCollection(
    collection: string,
    nextItems: Array<{ id: string; data: Record<string, unknown> }>,
  ): Promise<void> {
    const existing = await this.env.DB.query({ collection, limit: 100 });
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
