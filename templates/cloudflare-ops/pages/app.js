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
  filter: "",
  needsConnection: false,
  syncing: false,
  canSync: false,
};

const els = {
  badge: document.getElementById("connection-badge"),
  syncMeta: document.getElementById("sync-meta"),
  accountSelect: document.getElementById("account-select"),
  syncBtn: document.getElementById("sync-btn"),
  setupCard: document.getElementById("setup-card"),
  openConnectionsBtn: document.getElementById("open-connections-btn"),
  setupSyncBtn: document.getElementById("setup-sync-btn"),
  setupRecheckBtn: document.getElementById("setup-recheck-btn"),
  bootErrorBanner: document.getElementById("boot-error-banner"),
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

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function activeAccountId() {
  return state.selectedAccountId || state.meta?.activeAccountId || state.accounts[0]?.data?.accountId || "";
}

function filterByAccount(records) {
  const acct = activeAccountId();
  const q = state.filter.trim().toLowerCase();
  return records.filter((rec) => {
    if (acct && rec.data.accountId && rec.data.accountId !== acct) return false;
    return !q || JSON.stringify(rec.data).toLowerCase().includes(q);
  });
}

function renderAccountSelector() {
  const current = activeAccountId();
  const existing = [...els.accountSelect.querySelectorAll("fl-option")].map((opt) => opt.getAttribute("value"));
  const nextIds = state.accounts.map((a) => String(a.data.accountId));
  if (JSON.stringify(existing) !== JSON.stringify(nextIds)) {
    const options = state.accounts.map((a) => {
      const opt = document.createElement("fl-option");
      opt.setAttribute("value", String(a.data.accountId ?? ""));
      opt.textContent = String(a.data.name ?? a.data.accountId ?? "");
      return opt;
    });
    els.accountSelect.replaceChildren(...options);
  }
  if (current && els.accountSelect.value !== current) els.accountSelect.value = current;
  els.accountSelect.disabled = state.accounts.length === 0;
}

function renderTableInto(container, headers, rows, emptyTitle, emptyDesc) {
  if (rows.length === 0) {
    container.classList.remove("fl-table-wrap");
    const empty = el("div", "fl-empty");
    empty.append(el("strong", "", emptyTitle), el("p", "", emptyDesc));
    container.replaceChildren(empty);
    return;
  }
  container.classList.add("fl-table-wrap");
  const table = el("table", "fl-table");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const heading of headers) headRow.appendChild(el("th", "", heading));
  thead.appendChild(headRow);

  const tbody = document.createElement("tbody");
  for (const cols of rows) {
    const tr = document.createElement("tr");
    for (const col of cols) {
      const td = document.createElement("td");
      if (col instanceof Node) td.appendChild(col);
      else td.textContent = String(col ?? "");
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.append(thead, tbody);
  container.replaceChildren(table);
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
  els.badge.textContent = connected ? "Connected" : "Sample Snapshot";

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

  renderTableInto(
    els.panelZones,
    ["Zone", "Status", "Plan", "Nameservers", "Updated"],
    zones.map((z) => [
      el("span", "ops-mono", z.data.name ?? z.id),
      el("span", `fl-badge ${z.data.status === "active" ? "fl-badge-success" : "fl-badge-warning"}`, z.data.status ?? "unknown"),
      z.data.plan ?? "Free",
      el("span", "ops-mono", (z.data.nameServers ?? []).slice(0, 2).join(", ") || "—"),
      fmtDate(z.data.modifiedOn),
    ]),
    "No zones cached",
    "Click Sync from Cloudflare to fetch zones for this account.",
  );

  renderTableInto(
    els.panelWorkers,
    ["Script", "Compatibility", "Usage model", "Handlers", "Modified"],
    workers.map((w) => [
      el("span", "ops-mono", w.data.scriptName ?? w.id),
      el("span", "ops-mono", w.data.compatibilityDate ?? "—"),
      el("span", "fl-badge fl-badge-info", w.data.usageModel ?? "standard"),
      (w.data.handlers ?? []).join(", ") || "fetch",
      fmtDate(w.data.modifiedOn),
    ]),
    "No Workers cached",
    "Click Sync from Cloudflare to list deployed Workers scripts.",
  );

  renderTableInto(
    els.panelD1,
    ["Database", "UUID", "Tables", "Size", "Created"],
    d1.map((rec) => [
      el("span", "ops-mono", rec.data.name),
      el("span", "ops-mono", rec.data.uuid),
      fmtNum(rec.data.numTables),
      fmtBytes(rec.data.fileSize),
      fmtDate(rec.data.createdAt),
    ]),
    "No D1 databases cached",
    "D1 databases in the selected Cloudflare account will appear here.",
  );

  renderTableInto(
    els.panelR2,
    ["Bucket", "Location", "Storage class", "Created"],
    r2.map((rec) => [
      el("span", "ops-mono", rec.data.name),
      el("span", "fl-badge", rec.data.location ?? "—"),
      rec.data.storageClass ?? "Standard",
      fmtDate(rec.data.creationDate),
    ]),
    "No R2 buckets cached",
    "R2 object storage buckets in the selected Cloudflare account will appear here.",
  );

  renderTableInto(
    els.panelObservability,
    ["Worker / Service", "24h Requests", "24h Errors", "Subrequests", "Source"],
    telemetry.map((rec) => [
      el("span", "ops-mono", rec.data.service),
      fmtNum(rec.data.requests),
      rec.data.errors > 0
        ? el("span", "fl-badge fl-badge-destructive", fmtNum(rec.data.errors))
        : el("span", "fl-badge fl-badge-success", "0"),
      fmtNum(rec.data.subrequests),
      el("span", "ops-mono", rec.data.source ?? "—"),
    ]),
    "No 24h Workers telemetry cached",
    "Workers Analytics GraphQL telemetry appears after syncing an account with Workers traffic.",
  );
}

async function boot() {
  const { db, site } = await createSiteClient();
  const env = await db.env();
  const cfApiHandle = site.apis.open("cloudflare");

  els.viewerPill.textContent = `Signed in as ${site.viewer?.name ?? site.viewer?.uid ?? "Member"}`;

  async function refreshConnectionStatus() {
    try {
      const [apis, status] = await Promise.all([
        site.apis.list().catch(() => []),
        env.CLOUDFLARE ? env.CLOUDFLARE.status() : Promise.resolve(null),
      ]);
      const cfApi = apis.find((a) => a.id === "cloudflare");
      if (status) {
        state.canSync = Boolean(status.canSync);
        state.needsConnection = Boolean(cfApi?.needsGrant) || (!status.connected && !state.meta?.connected);
        if (status.activeAccountId && !state.selectedAccountId) {
          state.selectedAccountId = status.activeAccountId;
        }
      } else {
        state.canSync = false;
        state.needsConnection = Boolean(cfApi?.needsGrant) || !state.meta?.connected;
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
      await cfApiHandle.requestAccess({
        reason: "Sync Cloudflare accounts, zones, Workers, D1, and R2 inventory.",
      });
      await refreshConnectionStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        flToast({ title: "Unable to configure Cloudflare access", description: msg, variant: "warning" });
      }
    }
  }

  async function runSync() {
    if (state.syncing || !env.CLOUDFLARE) return;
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
        flToast({ title: "Cloudflare snapshot synced", description: result.message, variant: "success" });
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

  db.collection("cf_meta").live({ limit: 5 }).subscribe(({ records }) => {
    const latest = records.find((r) => r.id === "latest");
    state.meta = latest ? latest.data : null;
    if (state.meta?.connected) state.needsConnection = false;
    render();
  });
  db.collection("cf_accounts").live({ limit: 50 }).subscribe(({ records }) => { state.accounts = records; render(); });
  db.collection("cf_zones").live({ limit: 200 }).subscribe(({ records }) => { state.zones = records; render(); });
  db.collection("cf_workers").live({ limit: 200 }).subscribe(({ records }) => { state.workers = records; render(); });
  db.collection("cf_d1").live({ limit: 200 }).subscribe(({ records }) => { state.d1 = records; render(); });
  db.collection("cf_r2").live({ limit: 200 }).subscribe(({ records }) => { state.r2 = records; render(); });
  db.collection("cf_telemetry").live({ limit: 100 }).subscribe(({ records }) => { state.telemetry = records; render(); });

  els.accountSelect.addEventListener("change", (event) => {
    state.selectedAccountId = event.target.value || "";
    render();
  });
  els.filterInput.addEventListener("input", (event) => {
    state.filter = event.target.value || "";
    render();
  });
  els.syncBtn.addEventListener("click", () => void runSync());
  els.openConnectionsBtn.addEventListener("click", () => void requestCloudflareAccess());
  els.setupSyncBtn.addEventListener("click", () => void runSync());
  els.setupRecheckBtn.addEventListener("click", () => void refreshConnectionStatus());

  await refreshConnectionStatus();
}

boot().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (els.badge) {
    els.badge.className = "fl-badge fl-badge-destructive";
    els.badge.textContent = "Startup Error";
  }
  if (els.syncMeta) els.syncMeta.textContent = "Could not initialize Cloudflare Ops.";
  if (els.bootErrorBanner) {
    els.bootErrorBanner.replaceChildren(el("strong", "", "Failed to initialize Cloudflare Ops"), el("p", "", msg));
    els.bootErrorBanner.classList.remove("ops-hidden");
  }
  flToast({ title: "Failed to initialize Cloudflare Ops", description: msg, variant: "error" });
});
