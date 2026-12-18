import { createSiteClient } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

const state = {
  meta: null,
  services: [],
  lambdas: [],
  costs: [],
  instances: [],
  buckets: [],
  region: "us-east-1",
  grantedResources: [],
  filter: "",
  needsConnection: true,
  syncing: false,
  canSync: false,
};

const els = {
  badge: document.getElementById("connection-badge"),
  regionScopeChip: document.getElementById("region-scope-chip"),
  s3ScopeChip: document.getElementById("s3-scope-chip"),
  syncMeta: document.getElementById("sync-meta"),
  regionSelect: document.getElementById("region-select"),
  scopeRegionBtn: document.getElementById("scope-region-btn"),
  scopeS3Btn: document.getElementById("scope-s3-btn"),
  syncBtn: document.getElementById("sync-btn"),
  setupCard: document.getElementById("setup-card"),
  openConnectionsBtn: document.getElementById("open-connections-btn"),
  setupSyncBtn: document.getElementById("setup-sync-btn"),
  setupRecheckBtn: document.getElementById("setup-recheck-btn"),
  warningBanner: document.getElementById("warning-banner"),
  kpiSpend: document.getElementById("kpi-spend"),
  kpiSpendSub: document.getElementById("kpi-spend-sub"),
  kpiHealth: document.getElementById("kpi-health"),
  kpiHealthSub: document.getElementById("kpi-health-sub"),
  kpiLambda: document.getElementById("kpi-lambda"),
  kpiLambdaSub: document.getElementById("kpi-lambda-sub"),
  kpiEc2: document.getElementById("kpi-ec2"),
  kpiEc2Sub: document.getElementById("kpi-ec2-sub"),
  kpiS3: document.getElementById("kpi-s3"),
  kpiS3Sub: document.getElementById("kpi-s3-sub"),
  filterInput: document.getElementById("filter-input"),
  viewerPill: document.getElementById("viewer-pill"),
  panelHealth: document.getElementById("panel-health"),
  panelLambdas: document.getElementById("panel-lambdas"),
  panelCosts: document.getElementById("panel-costs"),
  panelEc2: document.getElementById("panel-ec2"),
  panelS3: document.getElementById("panel-s3"),
};

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtNum(n) {
  return typeof n === "number" && Number.isFinite(n) ? n.toLocaleString() : "—";
}

function fmtUsd(n) {
  return typeof n === "number" && Number.isFinite(n)
    ? n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 })
    : "—";
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function filterRecords(records) {
  const q = state.filter.trim().toLowerCase();
  if (!q) return records;
  return records.filter((rec) => JSON.stringify(rec.data).toLowerCase().includes(q));
}

function renderEmpty(title, desc) {
  return `<div class="fl-empty"><strong>${esc(title)}</strong><p>${esc(desc)}</p></div>`;
}

function renderTable(headers, rows, emptyTitle, emptyDesc) {
  if (rows.length === 0) return renderEmpty(emptyTitle, emptyDesc);
  const headHtml = headers.map((h) => `<th>${esc(h)}</th>`).join("");
  const bodyHtml = rows.map((cols) => `<tr>${cols.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
  return `<table class="fl-table"><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table>`;
}

function render() {
  const services = filterRecords(state.services);
  const lambdas = filterRecords(state.lambdas);
  const costs = filterRecords(state.costs).sort(
    (a, b) => Number(b.data.currentUsd ?? 0) - Number(a.data.currentUsd ?? 0),
  );
  const instances = filterRecords(state.instances);
  const buckets = filterRecords(state.buckets);

  const connected = Boolean(state.meta?.connected) && !state.needsConnection;
  els.badge.className = `fl-badge ${connected ? "fl-badge-success" : "fl-badge-warning"}`;
  els.badge.textContent = connected ? "OIDC Connected" : "Sample Snapshot";

  const grantedRegions = state.grantedResources.filter((r) => r.kind === "region");
  const grantedBuckets = state.grantedResources.filter((r) => r.kind === "s3_bucket");

  if (grantedRegions.length > 0) {
    els.regionScopeChip.textContent =
      grantedRegions.length === 1
        ? `Region: ${grantedRegions[0].id}`
        : `Regions: ${grantedRegions.map((r) => r.id).join(", ")}`;
    els.regionScopeChip.classList.remove("ops-hidden");
  } else {
    els.regionScopeChip.classList.add("ops-hidden");
  }

  if (grantedBuckets.length > 0) {
    els.s3ScopeChip.textContent =
      grantedBuckets.length === 1
        ? `S3: ${grantedBuckets[0].label || grantedBuckets[0].id}`
        : `S3: ${grantedBuckets.length} buckets`;
    els.s3ScopeChip.classList.remove("ops-hidden");
  } else {
    els.s3ScopeChip.classList.add("ops-hidden");
  }

  els.scopeRegionBtn.classList.toggle("ops-hidden", !connected);
  els.scopeS3Btn.classList.toggle("ops-hidden", !connected);
  els.setupCard.classList.toggle("ops-hidden", connected);

  if (state.meta?.lastSyncedAt) {
    els.syncMeta.textContent = `${state.meta.accountLabel ?? state.region} · Updated ${fmtDate(state.meta.lastSyncedAt)} (${state.meta.lastSyncedBy ?? "Sample"})`;
  } else {
    els.syncMeta.textContent = "Connect a keyless AWS IAM Role (OIDC) and pick an AWS Region to sync live snapshots.";
  }

  if (state.meta?.lastError) {
    els.warningBanner.textContent = `Partial sync notes: ${state.meta.lastError}`;
    els.warningBanner.classList.remove("ops-hidden");
  } else {
    els.warningBanner.classList.add("ops-hidden");
  }

  els.syncBtn.disabled = state.syncing || !state.canSync;
  els.syncBtn.textContent = state.syncing ? "Syncing…" : "Sync from AWS";
  els.setupSyncBtn.disabled = state.syncing || !state.canSync;

  // KPI strip
  const totalSpend = costs.reduce((acc, c) => acc + Number(c.data.currentUsd ?? 0), 0);
  const spend = state.meta?.monthlySpendUsd ?? totalSpend;
  const budget = state.meta?.budgetUsd ?? 6500;
  els.kpiSpend.textContent = fmtUsd(spend);
  els.kpiSpendSub.textContent = budget > 0 ? `${Math.round((spend / budget) * 100)}% of ${fmtUsd(budget)} budget` : "Month-to-date";

  const healthyCount = state.services.filter((s) => s.data.status === "healthy").length;
  const activeAlarms = state.services.reduce((acc, s) => acc + Number(s.data.alarmsInAlarm ?? 0), 0);
  els.kpiHealth.textContent = state.services.length > 0 ? `${healthyCount} / ${state.services.length}` : "—";
  els.kpiHealthSub.textContent = activeAlarms > 0 ? `${activeAlarms} alarm active` : "All alarms clear";

  const totalInvocations = state.lambdas.reduce((acc, f) => acc + Number(f.data.invocations24h ?? 0), 0);
  const totalErrors = state.lambdas.reduce((acc, f) => acc + Number(f.data.errors24h ?? 0), 0);
  els.kpiLambda.textContent = totalInvocations > 0 ? fmtNum(totalInvocations) : fmtNum(state.lambdas.length);
  els.kpiLambdaSub.textContent = `${state.lambdas.length} functions · ${fmtNum(totalErrors)} errors`;

  const runningEc2 = state.instances.filter((i) => i.data.state === "running").length;
  els.kpiEc2.textContent = `${runningEc2} / ${state.instances.length}`;
  els.kpiEc2Sub.textContent = "Running / total instances";

  const totalGb = state.buckets.reduce((acc, b) => acc + Number(b.data.storageGb ?? 0), 0);
  els.kpiS3.textContent = fmtNum(state.buckets.length);
  els.kpiS3Sub.textContent = totalGb > 0 ? `${fmtNum(totalGb)} GB stored` : "S3 buckets";

  // Panels
  els.panelHealth.innerHTML = renderTable(
    ["Service", "Component", "Status", "Alarms", "p95 Latency", "Availability"],
    services.map((s) => {
      const ok = s.data.status === "healthy";
      return [
        `<strong>${esc(s.data.service)}</strong>`,
        esc(s.data.component ?? "—"),
        `<span class="fl-badge ${ok ? "fl-badge-success" : "fl-badge-warning"}">${esc(s.data.status ?? "unknown")}</span>`,
        Number(s.data.alarmsInAlarm ?? 0) > 0
          ? `<span class="fl-badge fl-badge-destructive">${fmtNum(s.data.alarmsInAlarm)}</span>`
          : `<span class="fl-badge">0</span>`,
        `<span class="ops-mono">${s.data.p95LatencyMs ? `${fmtNum(s.data.p95LatencyMs)} ms` : "—"}</span>`,
        `<span class="ops-mono">${s.data.availabilityPct ? `${Number(s.data.availabilityPct).toFixed(2)}%` : "—"}</span>`,
      ];
    }),
    "No service checks cached",
    "Sync from AWS to inspect CloudWatch service health.",
  );

  els.panelLambdas.innerHTML = renderTable(
    ["Function", "Runtime", "Memory", "24h Invocations", "24h Errors", "p95 Duration"],
    lambdas.map((f) => [
      `<span class="ops-mono">${esc(f.data.functionName)}</span>`,
      `<span class="fl-badge fl-badge-info">${esc(f.data.runtime)}</span>`,
      `<span class="ops-mono">${fmtNum(f.data.memoryMb)} MB</span>`,
      fmtNum(f.data.invocations24h),
      Number(f.data.errors24h ?? 0) > 0
        ? `<span class="fl-badge fl-badge-destructive">${fmtNum(f.data.errors24h)}</span>`
        : `<span class="fl-badge fl-badge-success">0</span>`,
      `<span class="ops-mono">${f.data.p95DurationMs ? `${fmtNum(f.data.p95DurationMs)} ms` : "—"}</span>`,
    ]),
    "No Lambda functions cached",
    "Connect AWS OIDC and click Sync from AWS to list Lambda functions.",
  );

  els.panelCosts.innerHTML = renderTable(
    ["Service", "Month-to-Date", "Prior Month", "Delta", "Share"],
    costs.map((c) => {
      const delta = Number(c.data.changePct ?? 0);
      const deltaBadge =
        delta > 0
          ? `<span class="fl-badge fl-badge-warning">+${delta.toFixed(1)}%</span>`
          : delta < 0
            ? `<span class="fl-badge fl-badge-success">${delta.toFixed(1)}%</span>`
            : `<span class="fl-badge">0.0%</span>`;
      const share = Math.max(0, Math.min(100, Number(c.data.sharePct ?? 0)));
      return [
        `<strong>${esc(c.data.service)}</strong>`,
        `<span class="ops-mono">${fmtUsd(c.data.currentUsd)}</span>`,
        `<span class="ops-mono">${fmtUsd(c.data.previousUsd)}</span>`,
        deltaBadge,
        `<span class="ops-cost-bar"><span class="ops-cost-fill" style="width:${share}%"></span></span><span class="ops-mono">${share.toFixed(1)}%</span>`,
      ];
    }),
    "No Cost Explorer records cached",
    "Monthly AWS Cost Explorer breakdown appears here after syncing.",
  );

  els.panelEc2.innerHTML = renderTable(
    ["Instance", "Name", "Type", "AZ", "State", "Avg CPU"],
    instances.map((i) => [
      `<span class="ops-mono">${esc(i.data.instanceId)}</span>`,
      esc(i.data.name ?? "—"),
      `<span class="ops-mono">${esc(i.data.instanceType)}</span>`,
      `<span class="ops-mono">${esc(i.data.az)}</span>`,
      `<span class="fl-badge ${i.data.state === "running" ? "fl-badge-success" : "fl-badge-secondary"}">${esc(i.data.state)}</span>`,
      `<span class="ops-mono">${Number(i.data.cpuAvgPct ?? 0).toFixed(1)}%</span>`,
    ]),
    "No EC2 instances cached",
    "EC2 instances in the selected region appear here after syncing.",
  );

  els.panelS3.innerHTML = renderTable(
    ["Bucket", "Region", "Storage", "Versioning", "Encryption"],
    buckets.map((b) => [
      `<span class="ops-mono">${esc(b.data.name)}</span>`,
      `<span class="fl-badge">${esc(b.data.region)}</span>`,
      `<span class="ops-mono">${b.data.storageGb ? `${fmtNum(b.data.storageGb)} GB` : "—"}</span>`,
      `<span class="fl-badge ${b.data.versioning === "Enabled" ? "fl-badge-success" : "fl-badge-warning"}">${esc(b.data.versioning ?? "—")}</span>`,
      `<span class="ops-mono">${esc(b.data.encryption ?? "SSE-S3")}</span>`,
    ]),
    "No S3 buckets cached",
    "S3 buckets visible to your IAM role appear here after syncing.",
  );
}

async function boot() {
  const { db, site } = await createSiteClient();
  const env = await db.env();
  const awsApiHandle = site.apis.open("aws");

  els.viewerPill.textContent = `Signed in as ${site.viewer?.name ?? site.viewer?.uid ?? "Member"}`;

  function setSelectedRegion(regionId) {
    if (!regionId) return;
    state.region = regionId;
    const hasOption = [...els.regionSelect.querySelectorAll("fl-option")].some(
      (opt) => opt.getAttribute("value") === regionId,
    );
    if (!hasOption) {
      const opt = document.createElement("fl-option");
      opt.setAttribute("value", regionId);
      opt.textContent = regionId;
      els.regionSelect.appendChild(opt);
    }
    els.regionSelect.value = regionId;
  }

  function applyGrantedResources(resources, preferGrantedRegion = true) {
    state.grantedResources = Array.isArray(resources) ? resources : [];
    const grantedRegion = state.grantedResources.find((r) => r.kind === "region");
    if (preferGrantedRegion && grantedRegion?.id) {
      setSelectedRegion(grantedRegion.id);
    }
  }

  async function refreshConnectionStatus() {
    try {
      const [apis, status] = await Promise.all([
        site.apis.list().catch(() => []),
        env.AWS_OPS.status(),
      ]);
      const awsApi = apis.find((a) => a.id === "aws");
      applyGrantedResources(awsApi?.resources, true);
      state.canSync = Boolean(status.canSync);
      state.needsConnection = Boolean(awsApi?.needsGrant) || !status.connected;
      const hasGrantedRegion = state.grantedResources.some((r) => r.kind === "region");
      if (!hasGrantedRegion && status.region) {
        setSelectedRegion(status.region);
      }
      render();
    } catch (err) {
      flToast({
        title: "Unable to check AWS status",
        description: err instanceof Error ? err.message : String(err),
        variant: "error",
      });
    }
  }

  async function requestAwsRegionAccess() {
    try {
      if (typeof awsApiHandle.requestAccess === "function") {
        const updated = await awsApiHandle.requestAccess({
          reason: "Monitor CloudWatch alarms, Cost Explorer spend, Lambda, EC2, and S3 in this region",
          resource: { kind: "region", label: "AWS Region" },
        });
        if (updated?.resources) applyGrantedResources(updated.resources, true);
      } else {
        await site.open("/settings/connections?setup=aws");
      }
      await refreshConnectionStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        flToast({
          title: "Unable to configure AWS access",
          description: msg,
          variant: "warning",
        });
      }
    }
  }

  async function requestAwsS3Access() {
    try {
      if (typeof awsApiHandle.requestAccess === "function") {
        const updated = await awsApiHandle.requestAccess({
          reason: "Restrict S3 inventory and inspection to specific approved buckets",
          resource: { kind: "s3_bucket", label: "S3 Buckets", multiple: true },
        });
        if (updated?.resources) applyGrantedResources(updated.resources, false);
      } else {
        await site.open("/settings/connections?setup=aws");
      }
      await refreshConnectionStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        flToast({
          title: "Unable to scope S3 buckets",
          description: msg,
          variant: "warning",
        });
      }
    }
  }

  async function runSync() {
    if (state.syncing) return;
    state.syncing = true;
    render();
    try {
      const result = await env.AWS_OPS.sync(state.region);
      if (!result.ok) {
        state.needsConnection = Boolean(result.needsConnection);
        flToast({
          title: result.needsConnection ? "Keyless AWS OIDC connection required" : "AWS sync failed",
          description: result.message,
          variant: "warning",
        });
      } else {
        state.needsConnection = false;
        flToast({
          title: "AWS snapshot synced",
          description: result.message,
          variant: "success",
        });
      }
    } catch (err) {
      flToast({
        title: "AWS sync failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "error",
      });
    } finally {
      state.syncing = false;
      render();
    }
  }

  db.collection("aws_meta").live({ limit: 5 }).subscribe(({ records }) => {
    const latest = records.find((r) => r.id === "latest");
    state.meta = latest ? latest.data : null;
    if (state.meta?.connected) state.needsConnection = false;
    render();
  });
  db.collection("aws_services").live({ limit: 100 }).subscribe(({ records }) => {
    state.services = records;
    render();
  });
  db.collection("aws_lambdas").live({ limit: 200 }).subscribe(({ records }) => {
    state.lambdas = records;
    render();
  });
  db.collection("aws_costs").live({ limit: 100 }).subscribe(({ records }) => {
    state.costs = records;
    render();
  });
  db.collection("aws_instances").live({ limit: 200 }).subscribe(({ records }) => {
    state.instances = records;
    render();
  });
  db.collection("aws_buckets").live({ limit: 200 }).subscribe(({ records }) => {
    state.buckets = records;
    render();
  });

  els.regionSelect.addEventListener("change", (event) => {
    state.region = event.target.value || "us-east-1";
    render();
  });
  els.filterInput.addEventListener("input", (event) => {
    state.filter = event.target.value || "";
    render();
  });
  els.syncBtn.addEventListener("click", () => void runSync());
  els.scopeRegionBtn.addEventListener("click", () => void requestAwsRegionAccess());
  els.scopeS3Btn.addEventListener("click", () => void requestAwsS3Access());
  els.openConnectionsBtn.addEventListener("click", () => void requestAwsRegionAccess());
  els.setupSyncBtn.addEventListener("click", () => void runSync());
  els.setupRecheckBtn.addEventListener("click", () => void refreshConnectionStatus());

  await refreshConnectionStatus();
}

void boot();
