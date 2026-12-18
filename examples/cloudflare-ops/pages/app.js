import { createSiteClient } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

const state = {
  accounts: [],
  zones: [],
  workers: [],
  d1: [],
  r2: [],
  telemetry: [],
  meta: null,
  selectedAccountId: "",
  grantedResources: [],
  filter: "",
  needsConnection: false,
  syncing: false,
  canSync: false,
};

const els = {
  badge: document.getElementById("connection-badge"),
  scopeChip: document.getElementById("scope-chip"),
  syncMeta: document.getElementById("sync-meta"),
  accountSelect: document.getElementById("account-select"),
  scopeBtn: document.getElementById("scope-btn"),
  syncBtn: document.getElementById("sync-btn"),
  setupCard: document.getElementById("setup-card"),
  openConnectionsBtn: document.getElementById("open-connections-btn"),
  setupSyncBtn: document.getElementById("setup-sync-btn"),
  setupRecheckBtn: document.getElementById("setup-recheck-btn"),
  warningBanner: document.getElementById("warning-banner"),
  kpiZones: document.getElementById("kpi-zones"),
  kpiZonesSub: document.getElementById("kpi-zones-sub"),
  kpiWorkers: document.getElementById("kpi-workers"),
  kpiD1: document.getElementById("kpi-d1"),
  kpiR2: document.getElementById("kpi-r2"),
  kpiRequests: document.getElementById("kpi-requests"),
  kpiErrors: document.getElementById("kpi-errors"),
  filterInput: document.getElementById("filter-input"),
  viewerPill: document.getElementById("viewer-pill"),
  panelZones: document.getElementById("panel-zones"),
  panelWorkers: document.getElementById("panel-workers"),
  panelD1: document.getElementById("panel-d1"),
  panelR2: document.getElementById("panel-r2"),
  panelObservability: document.getElementById("panel-observability"),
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

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(val >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function activeAccountId() {
  return (
    state.selectedAccountId ||
    state.meta?.activeAccountId ||
    state.accounts[0]?.data?.accountId ||
    ""
  );
}

function filterByAccount(records) {
  const acct = activeAccountId();
  const q = state.filter.trim().toLowerCase();
  return records.filter((rec) => {
    if (acct && rec.data.accountId && rec.data.accountId !== acct) return false;
    if (!q) return true;
    return JSON.stringify(rec.data).toLowerCase().includes(q);
  });
}

function renderAccountSelector() {
  const current = activeAccountId();
  const existing = [...els.accountSelect.querySelectorAll("fl-option")].map((el) => el.getAttribute("value"));
  const nextIds = state.accounts.map((a) => String(a.data.accountId));
  if (JSON.stringify(existing) !== JSON.stringify(nextIds)) {
    els.accountSelect.innerHTML = state.accounts
      .map((a) => `<fl-option value="${esc(a.data.accountId)}">${esc(a.data.name)}</fl-option>`)
      .join("");
  }
  if (current && els.accountSelect.value !== current) {
    els.accountSelect.value = current;
  }
  els.accountSelect.disabled = state.accounts.length === 0;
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
  renderAccountSelector();

  const zones = filterByAccount(state.zones);
  const workers = filterByAccount(state.workers);
  const d1 = filterByAccount(state.d1);
  const r2 = filterByAccount(state.r2);
  const telemetry = filterByAccount(state.telemetry);

  const connected = Boolean(state.meta?.connected) && !state.needsConnection;
  els.badge.className = `fl-badge ${connected ? "fl-badge-success" : "fl-badge-warning"}`;
  els.badge.textContent = connected ? "Connected" : "Connect Cloudflare";

  const scopedAccount = state.grantedResources.find((r) => r.kind === "account");
  const scopedZones = state.grantedResources.filter((r) => r.kind === "zone");
  if (scopedAccount || scopedZones.length > 0) {
    const parts = [];
    if (scopedAccount) parts.push(`Account: ${scopedAccount.label || scopedAccount.id}`);
    if (scopedZones.length > 0) {
      parts.push(
        scopedZones.length === 1
          ? `Zone: ${scopedZones[0].label || scopedZones[0].id}`
          : `${scopedZones.length} zones`,
      );
    }
    els.scopeChip.textContent = `Scoped · ${parts.join(" · ")}`;
    els.scopeChip.classList.remove("ops-hidden");
  } else {
    els.scopeChip.classList.add("ops-hidden");
  }

  els.scopeBtn.classList.toggle("ops-hidden", !connected);
  els.setupCard.classList.toggle("ops-hidden", !state.needsConnection && Boolean(state.meta?.connected));

  if (state.meta?.lastSyncedAt) {
    els.syncMeta.textContent = `Account ${state.meta.activeAccountName ?? activeAccountId()} · Last synced ${fmtDate(state.meta.lastSyncedAt)} by ${state.meta.lastSyncedBy ?? "Operator"}`;
  } else {
    els.syncMeta.textContent = "No snapshots synced yet. Connect Cloudflare and click Sync to populate live inventory.";
  }

  if (state.meta?.lastError) {
    els.warningBanner.textContent = `Partial sync notes: ${state.meta.lastError}`;
    els.warningBanner.classList.remove("ops-hidden");
  } else {
    els.warningBanner.classList.add("ops-hidden");
  }

  els.syncBtn.disabled = state.syncing || !state.canSync;
  els.syncBtn.textContent = state.syncing ? "Syncing…" : "Sync from Cloudflare";
  els.setupSyncBtn.disabled = state.syncing || !state.canSync;

  const activeZones = zones.filter((z) => z.data.status === "active").length;
  els.kpiZones.textContent = state.meta ? fmtNum(zones.length) : "—";
  els.kpiZonesSub.textContent = state.meta ? `${activeZones} active` : "Active DNS zones";
  els.kpiWorkers.textContent = state.meta ? fmtNum(workers.length) : "—";
  els.kpiD1.textContent = state.meta ? fmtNum(d1.length) : "—";
  els.kpiR2.textContent = state.meta ? fmtNum(r2.length) : "—";

  const a24 = state.meta?.analytics24h;
  els.kpiRequests.textContent = a24 ? fmtNum(a24.requests) : "—";
  els.kpiErrors.textContent = a24
    ? `${fmtNum(a24.errors)} errors · ${fmtNum(a24.subrequests)} subrequests`
    : "Workers invocations";

  els.panelZones.innerHTML = renderTable(
    ["Zone", "Status", "Plan", "Nameservers", "Updated"],
    zones.map((z) => [
      `<span class="ops-mono">${esc(z.data.name)}</span>`,
      `<span class="fl-badge ${z.data.status === "active" ? "fl-badge-success" : "fl-badge-warning"}">${esc(z.data.status)}</span>`,
      esc(z.data.plan ?? "Free"),
      `<span class="ops-mono">${esc((z.data.nameServers ?? []).slice(0, 2).join(", ") || "—")}</span>`,
      esc(fmtDate(z.data.modifiedOn)),
    ]),
    "No zones cached",
    "Click Sync from Cloudflare to fetch zones for this account.",
  );

  els.panelWorkers.innerHTML = renderTable(
    ["Script", "Compatibility", "Usage model", "Handlers", "Modified"],
    workers.map((w) => [
      `<span class="ops-mono">${esc(w.data.scriptName)}</span>`,
      `<span class="ops-mono">${esc(w.data.compatibilityDate)}</span>`,
      `<span class="fl-badge fl-badge-info">${esc(w.data.usageModel)}</span>`,
      esc((w.data.handlers ?? []).join(", ") || "fetch"),
      esc(fmtDate(w.data.modifiedOn)),
    ]),
    "No Workers cached",
    "Click Sync from Cloudflare to list deployed Workers scripts.",
  );

  els.panelD1.innerHTML = renderTable(
    ["Database", "UUID", "Tables", "Size", "Created"],
    d1.map((rec) => [
      `<span class="ops-mono">${esc(rec.data.name)}</span>`,
      `<span class="ops-mono">${esc(rec.data.uuid)}</span>`,
      fmtNum(rec.data.numTables),
      esc(fmtBytes(rec.data.fileSize)),
      esc(fmtDate(rec.data.createdAt)),
    ]),
    "No D1 databases cached",
    "D1 databases in the selected Cloudflare account will appear here.",
  );

  els.panelR2.innerHTML = renderTable(
    ["Bucket", "Location", "Storage class", "Created"],
    r2.map((rec) => [
      `<span class="ops-mono">${esc(rec.data.name)}</span>`,
      `<span class="fl-badge">${esc(rec.data.location)}</span>`,
      esc(rec.data.storageClass ?? "Standard"),
      esc(fmtDate(rec.data.creationDate)),
    ]),
    "No R2 buckets cached",
    "R2 object storage buckets in the selected Cloudflare account will appear here.",
  );

  els.panelObservability.innerHTML = renderTable(
    ["Worker / Service", "24h Requests", "24h Errors", "Subrequests", "Source"],
    telemetry.map((rec) => [
      `<span class="ops-mono">${esc(rec.data.service)}</span>`,
      fmtNum(rec.data.requests),
      rec.data.errors > 0
        ? `<span class="fl-badge fl-badge-destructive">${fmtNum(rec.data.errors)}</span>`
        : `<span class="fl-badge fl-badge-success">0</span>`,
      fmtNum(rec.data.subrequests),
      `<span class="ops-mono">${esc(rec.data.source)}</span>`,
    ]),
    "No 24h Workers telemetry cached",
    "Workers Analytics GraphQL and Observability telemetry appear after syncing an account with Workers traffic.",
  );
}

async function boot() {
  const { db, site } = await createSiteClient();
  const env = await db.env();
  const cfApiHandle = site.apis.open("cloudflare");

  els.viewerPill.textContent = `Signed in as ${site.viewer?.name ?? site.viewer?.uid ?? "Member"}`;

  function applyGrantedResources(resources) {
    state.grantedResources = Array.isArray(resources) ? resources : [];
    const scopedAccount = state.grantedResources.find((r) => r.kind === "account");
    if (scopedAccount?.id && (!state.selectedAccountId || state.selectedAccountId === "acc_demo_prod")) {
      state.selectedAccountId = scopedAccount.id;
    }
  }

  async function refreshConnectionStatus() {
    try {
      const [apis, status] = await Promise.all([
        site.apis.list().catch(() => []),
        env.CLOUDFLARE.status(),
      ]);
      const cfApi = apis.find((a) => a.id === "cloudflare");
      applyGrantedResources(cfApi?.resources);
      state.canSync = Boolean(status.canSync);
      state.needsConnection = Boolean(cfApi?.needsGrant) || (!status.connected && !state.meta?.connected);
      if (status.activeAccountId && !state.selectedAccountId) {
        state.selectedAccountId = status.activeAccountId;
      }
      render();
    } catch (err) {
      flToast({
        title: "Unable to check Cloudflare status",
        description: err instanceof Error ? err.message : String(err),
        variant: "error",
      });
    }
  }

  async function requestCloudflareAccess() {
    try {
      if (typeof cfApiHandle.requestAccess === "function") {
        const updated = await cfApiHandle.requestAccess({
          reason: "Monitor Workers, D1, R2, and DNS zones for this Cloudflare account",
          resource: { kind: "account", label: "Cloudflare Account" },
        });
        if (updated?.resources) {
          applyGrantedResources(updated.resources);
          const scopedAccount = updated.resources.find((r) => r.kind === "account");
          if (scopedAccount?.id) state.selectedAccountId = scopedAccount.id;
        }
      } else {
        await site.open("/settings/connections?setup=cloudflare");
      }
      await refreshConnectionStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        flToast({
          title: "Unable to configure Cloudflare access",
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
      const result = await env.CLOUDFLARE.sync(state.selectedAccountId || undefined);
      if (!result.ok) {
        state.needsConnection = Boolean(result.needsConnection);
        flToast({
          title: result.needsConnection ? "Cloudflare connection required" : "Sync failed",
          description: result.message,
          variant: "warning",
        });
      } else {
        state.needsConnection = false;
        if (result.accountId) state.selectedAccountId = result.accountId;
        flToast({
          title: "Cloudflare snapshot synced",
          description: result.message,
          variant: "success",
        });
      }
    } catch (err) {
      flToast({
        title: "Sync failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "error",
      });
    } finally {
      state.syncing = false;
      render();
    }
  }

  // Subscribe to reactive LiveQuery collections (zero polling)
  db.collection("cf_meta").live({ limit: 5 }).subscribe(({ records }) => {
    const latest = records.find((r) => r.id === "latest");
    state.meta = latest ? latest.data : null;
    if (state.meta?.connected) state.needsConnection = false;
    render();
  });
  db.collection("cf_accounts").live({ limit: 50 }).subscribe(({ records }) => {
    state.accounts = records;
    render();
  });
  db.collection("cf_zones").live({ limit: 200 }).subscribe(({ records }) => {
    state.zones = records;
    render();
  });
  db.collection("cf_workers").live({ limit: 200 }).subscribe(({ records }) => {
    state.workers = records;
    render();
  });
  db.collection("cf_d1").live({ limit: 200 }).subscribe(({ records }) => {
    state.d1 = records;
    render();
  });
  db.collection("cf_r2").live({ limit: 200 }).subscribe(({ records }) => {
    state.r2 = records;
    render();
  });
  db.collection("cf_telemetry").live({ limit: 100 }).subscribe(({ records }) => {
    state.telemetry = records;
    render();
  });

  els.accountSelect.addEventListener("change", (event) => {
    state.selectedAccountId = event.target.value || "";
    render();
  });
  els.filterInput.addEventListener("input", (event) => {
    state.filter = event.target.value || "";
    render();
  });
  els.syncBtn.addEventListener("click", () => void runSync());
  els.scopeBtn.addEventListener("click", () => void requestCloudflareAccess());
  els.openConnectionsBtn?.addEventListener("click", () => void requestCloudflareAccess());
  els.setupSyncBtn.addEventListener("click", () => void runSync());
  els.setupRecheckBtn.addEventListener("click", () => void refreshConnectionStatus());

  await refreshConnectionStatus();
}

void boot();
