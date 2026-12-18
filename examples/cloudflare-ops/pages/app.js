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
  inspectTarget: null,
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
  inspectorDialog: document.getElementById("inspector-dialog"),
  inspectorTitle: document.getElementById("inspector-title"),
  inspectorSubtitle: document.getElementById("inspector-subtitle"),
  inspectorBody: document.getElementById("inspector-body"),
  inspectorRequestBtn: document.getElementById("inspector-request-btn"),
  inspectorRetryBtn: document.getElementById("inspector-retry-btn"),
  inspectorCloseBtn: document.getElementById("inspector-close-btn"),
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
  if (current && els.accountSelect.value !== current) {
    els.accountSelect.value = current;
  }
  els.accountSelect.disabled = state.accounts.length === 0;
}

function buildEmptyNode(title, desc) {
  const wrap = el("div", "fl-empty");
  wrap.append(el("strong", "", title), el("p", "", desc));
  return wrap;
}

function renderTableInto(container, headers, rows, emptyTitle, emptyDesc, lastColAlignRight = false) {
  if (rows.length === 0) {
    container.classList.remove("fl-table-wrap");
    container.replaceChildren(buildEmptyNode(emptyTitle, emptyDesc));
    return;
  }
  container.classList.add("fl-table-wrap");
  const table = el("table", "fl-table");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  headers.forEach((heading, idx) => {
    const th = el("th", lastColAlignRight && idx === headers.length - 1 ? "ops-actions-cell" : "", heading);
    headRow.appendChild(th);
  });
  thead.appendChild(headRow);

  const tbody = document.createElement("tbody");
  for (const cols of rows) {
    const tr = document.createElement("tr");
    cols.forEach((col, idx) => {
      const td = document.createElement("td");
      if (lastColAlignRight && idx === cols.length - 1) {
        td.className = "ops-actions-cell";
      }
      if (col instanceof Node) {
        td.appendChild(col);
      } else {
        td.textContent = String(col ?? "");
      }
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  }
  table.append(thead, tbody);
  container.replaceChildren(table);
}

function buildInspectButton(label, onClick, disabled = false, disabledTitle = "") {
  const btn = el("button", "fl-btn fl-btn-secondary fl-btn-sm", "Inspect");
  btn.type = "button";
  btn.disabled = Boolean(disabled);
  btn.setAttribute("aria-label", label);
  if (disabled && disabledTitle) {
    btn.title = disabledTitle;
  }
  if (!disabled) {
    btn.addEventListener("click", onClick);
  }
  return btn;
}

function buildDl(entries) {
  const dl = el("dl", "ops-dl");
  for (const [label, value] of entries) {
    dl.appendChild(el("dt", "", label));
    const dd = document.createElement("dd");
    if (value instanceof Node) {
      dd.appendChild(value);
    } else {
      dd.textContent = String(value ?? "—");
    }
    dl.appendChild(dd);
  }
  return dl;
}

function buildChipList(items, fallbackText, badgeClass = "fl-badge") {
  const values = Array.isArray(items) ? items.filter((v) => typeof v === "string" && v.length > 0) : [];
  if (values.length === 0) {
    return el("span", "ops-subtitle", fallbackText);
  }
  const wrap = el("span", "ops-chips");
  for (const item of values) {
    wrap.appendChild(el("span", badgeClass, item));
  }
  return wrap;
}

let onInspectZone = () => {};
let onInspectWorker = () => {};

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

  renderTableInto(
    els.panelZones,
    ["Zone", "Status", "Plan", "Nameservers", "Updated", "Capability"],
    zones.map((z) => {
      const zoneId = String(z.data.zoneId || z.id || "").trim();
      const zoneName = String(z.data.name || zoneId);
      return [
        el("span", "ops-mono", zoneName),
        el(
          "span",
          `fl-badge ${z.data.status === "active" ? "fl-badge-success" : "fl-badge-warning"}`,
          z.data.status ?? "unknown",
        ),
        z.data.plan ?? "Free",
        el("span", "ops-mono", (z.data.nameServers ?? []).slice(0, 2).join(", ") || "—"),
        fmtDate(z.data.modifiedOn),
        buildInspectButton(
          `Inspect zone ${zoneName}`,
          () => void onInspectZone({ zoneId, zoneName }),
          !zoneId,
          "Zone ID is missing for this row",
        ),
      ];
    }),
    "No zones cached",
    "Click Sync from Cloudflare to fetch zones for this account.",
    true,
  );

  renderTableInto(
    els.panelWorkers,
    ["Script", "Compatibility", "Usage model", "Handlers", "Modified", "Capability"],
    workers.map((w) => {
      const accountId = String(w.data.accountId || activeAccountId() || "").trim();
      const scriptName = String(w.data.scriptName || w.id || "").trim();
      return [
        el("span", "ops-mono", scriptName),
        el("span", "ops-mono", w.data.compatibilityDate ?? "—"),
        el("span", "fl-badge fl-badge-info", w.data.usageModel ?? "standard"),
        (w.data.handlers ?? []).join(", ") || "fetch",
        fmtDate(w.data.modifiedOn),
        buildInspectButton(
          `Inspect worker ${scriptName}`,
          () => void onInspectWorker({ accountId, scriptName }),
          !accountId || !scriptName,
          !accountId ? "Account ID is required before inspecting this Worker" : "Worker script name is missing",
        ),
      ];
    }),
    "No Workers cached",
    "Click Sync from Cloudflare to list deployed Workers scripts.",
    true,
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
    "Workers Analytics GraphQL and Observability telemetry appear after syncing an account with Workers traffic.",
  );
}

async function boot() {
  const { db, site } = await createSiteClient();
  const env = await db.env();
  const cfApiHandle = site.apis.open("cloudflare");
  let inspectSeq = 0;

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
        env.CLOUDFLARE ? env.CLOUDFLARE.status() : Promise.resolve(null),
      ]);
      const cfApi = apis.find((a) => a.id === "cloudflare");
      applyGrantedResources(cfApi?.resources);
      if (status) {
        state.canSync = Boolean(status.canSync);
        state.needsConnection = Boolean(cfApi?.needsGrant) || (!status.connected && !state.meta?.connected);
        if (status.activeAccountId && !state.selectedAccountId) {
          state.selectedAccountId = status.activeAccountId;
        }
      } else {
        state.canSync = false;
        state.needsConnection = Boolean(cfApi?.needsGrant) || !state.meta?.connected;
        flToast({
          title: "CLOUDFLARE binding unavailable",
          description: "The CLOUDFLARE Gatekeeper binding is not available to your account in this database.",
          variant: "warning",
        });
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

  async function requestCloudflareAccess(options) {
    try {
      if (typeof cfApiHandle.requestAccess === "function") {
        const updated = await cfApiHandle.requestAccess(
          options ?? {
            reason: "Monitor Workers, D1, R2, and DNS zones for this Cloudflare account",
            resource: { kind: "account", label: "Cloudflare Account" },
          },
        );
        if (updated?.resources) {
          applyGrantedResources(updated.resources);
          const scopedAccount = updated.resources.find((r) => r.kind === "account");
          if (scopedAccount?.id) state.selectedAccountId = scopedAccount.id;
        }
      } else {
        await site.open("/settings/connections?setup=cloudflare");
      }
      await refreshConnectionStatus();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        flToast({
          title: "Unable to configure Cloudflare access",
          description: msg,
          variant: "warning",
        });
      }
      return false;
    }
  }

  function showInspectorLoading(title, subtitle) {
    els.inspectorTitle.textContent = title;
    els.inspectorSubtitle.textContent = subtitle;
    els.inspectorRequestBtn.classList.add("ops-hidden");
    els.inspectorRetryBtn.classList.add("ops-hidden");
    const loading = el("p", "ops-subtitle", "Opening scoped capability handle via env.CLOUDFLARE…");
    els.inspectorBody.replaceChildren(loading);
    els.inspectorDialog.show();
  }

  function renderInspectorNotice(heading, detail) {
    els.inspectorRequestBtn.classList.add("ops-hidden");
    els.inspectorRetryBtn.classList.add("ops-hidden");
    const box = el("div", "ops-warning");
    const strong = el("strong", "", heading);
    const body = el("p", "ops-subtitle", detail);
    body.style.marginTop = "4px";
    box.append(strong, body);
    els.inspectorBody.replaceChildren(box);
  }

  function renderInspectorError(target, err) {
    const message = err instanceof Error ? err.message : String(err);
    const isScopeDenied = err?.code === "FORBIDDEN_SCOPE";
    const box = el("div", "ops-error-box");

    if (isScopeDenied) {
      const badgeRow = el("div", "fl-row fl-row-sm");
      badgeRow.append(
        el("span", "fl-badge fl-badge-destructive", "Scope Denied"),
        el("strong", "", target.kind === "worker" ? "Worker grant required" : "Zone grant required"),
      );

      const msgEl = el("p", "", message);
      const hintEl = el(
        "p",
        "ops-subtitle",
        target.kind === "worker"
          ? "CLOUDFLARE.openWorker() fails closed unless your Cloudflare grant covers this account and Worker script."
          : "CLOUDFLARE.openZone() fails closed unless your Cloudflare grant covers this DNS zone.",
      );

      box.append(badgeRow, msgEl, hintEl);
      els.inspectorBody.replaceChildren(box);

      els.inspectorRequestBtn.textContent =
        target.kind === "worker" ? "Request worker access" : "Request zone access";
      els.inspectorRequestBtn.classList.remove("ops-hidden");
      els.inspectorRetryBtn.classList.add("ops-hidden");
      return;
    }

    const badgeRow = el("div", "fl-row fl-row-sm");
    badgeRow.append(
      el("span", "fl-badge", "Inspection Failed"),
      el("strong", "", target.kind === "worker" ? "Unable to inspect Worker" : "Unable to inspect Zone"),
    );

    const msgEl = el("p", "", message || "An unexpected error occurred while inspecting this resource.");
    box.append(badgeRow, msgEl);
    els.inspectorBody.replaceChildren(box);

    els.inspectorRequestBtn.classList.add("ops-hidden");
    els.inspectorRetryBtn.classList.remove("ops-hidden");
  }

  function renderWorkerDetail(detail) {
    const headerRow = el("div", "fl-row fl-row-sm");
    headerRow.append(
      el("span", "fl-badge fl-badge-success", "Scoped Capability Verified"),
      el("span", "fl-badge fl-badge-info", "WorkerHandle"),
    );

    const dl = buildDl([
      ["Script", el("span", "ops-mono", detail.scriptName)],
      ["Account ID", el("span", "ops-mono", detail.accountId)],
      ["Usage model", el("span", "fl-badge fl-badge-info", detail.usageModel || "standard")],
      ["Compatibility", el("span", "ops-mono", detail.compatibilityDate || "—")],
      ["Handlers", buildChipList(detail.handlers, "fetch", "fl-badge")],
      ["Modified", fmtDate(detail.modifiedOn)],
      ["Last synced", fmtDate(detail.syncedAt)],
    ]);

    els.inspectorBody.replaceChildren(headerRow, dl);
  }

  function renderZoneDetail(detail) {
    const headerRow = el("div", "fl-row fl-row-sm");
    headerRow.append(
      el("span", "fl-badge fl-badge-success", "Scoped Capability Verified"),
      el("span", "fl-badge fl-badge-info", "ZoneHandle"),
    );

    const statusWrap = el("span", "ops-chips");
    statusWrap.appendChild(
      el(
        "span",
        `fl-badge ${detail.status === "active" ? "fl-badge-success" : "fl-badge-warning"}`,
        detail.status || "unknown",
      ),
    );
    if (detail.paused) {
      statusWrap.appendChild(el("span", "fl-badge fl-badge-warning", "Paused"));
    }

    const dl = buildDl([
      ["Zone", el("span", "ops-mono", detail.name)],
      ["Zone ID", el("span", "ops-mono", detail.zoneId)],
      ["Account ID", el("span", "ops-mono", detail.accountId || "—")],
      ["Status", statusWrap],
      ["Plan", detail.plan || "Free"],
      ["Nameservers", buildChipList(detail.nameServers, "—", "fl-badge ops-mono")],
      ["Modified", fmtDate(detail.modifiedOn)],
      ["Last synced", fmtDate(detail.syncedAt)],
    ]);

    els.inspectorBody.replaceChildren(headerRow, dl);
  }

  async function inspectWorker({ accountId, scriptName }) {
    const seq = ++inspectSeq;
    const cleanAccountId = typeof accountId === "string" ? accountId.trim() : "";
    const cleanScriptName = typeof scriptName === "string" ? scriptName.trim() : "";
    const target = { kind: "worker", accountId: cleanAccountId, scriptName: cleanScriptName };
    state.inspectTarget = target;
    showInspectorLoading(
      `Worker · ${cleanScriptName || "Unknown"}`,
      `Scoped handle via env.CLOUDFLARE.openWorker("${cleanAccountId}", "${cleanScriptName}")`,
    );

    if (!cleanAccountId || !cleanScriptName) {
      renderInspectorError(
        target,
        new Error("A valid Cloudflare account ID and Worker script name are required to inspect this Worker."),
      );
      return;
    }
    if (!env.CLOUDFLARE) {
      renderInspectorError(
        target,
        new Error("The CLOUDFLARE Gatekeeper binding is not available to your account in this database."),
      );
      return;
    }

    let handle = null;
    try {
      handle = await env.CLOUDFLARE.openWorker(cleanAccountId, cleanScriptName);
      const detail = await handle.summary();
      if (seq !== inspectSeq) return;
      if (!detail) {
        renderInspectorNotice(
          "No cached snapshot found",
          `Worker ${cleanScriptName} is within your grant, but no cached snapshot exists yet. Click Sync from Cloudflare to populate it.`,
        );
      } else {
        renderWorkerDetail(detail);
      }
    } catch (err) {
      if (seq !== inspectSeq) return;
      renderInspectorError(target, err);
    } finally {
      handle?.[Symbol.dispose]?.();
    }
  }

  async function inspectZone({ zoneId, zoneName }) {
    const seq = ++inspectSeq;
    const cleanZoneId = typeof zoneId === "string" ? zoneId.trim() : "";
    const target = { kind: "zone", zoneId: cleanZoneId, zoneName };
    state.inspectTarget = target;
    showInspectorLoading(
      `Zone · ${zoneName || cleanZoneId || "Unknown"}`,
      `Scoped handle via env.CLOUDFLARE.openZone("${cleanZoneId}")`,
    );

    if (!cleanZoneId) {
      renderInspectorError(target, new Error("A valid Cloudflare zone ID is required to inspect this DNS zone."));
      return;
    }
    if (!env.CLOUDFLARE) {
      renderInspectorError(
        target,
        new Error("The CLOUDFLARE Gatekeeper binding is not available to your account in this database."),
      );
      return;
    }

    let handle = null;
    try {
      handle = await env.CLOUDFLARE.openZone(cleanZoneId);
      const detail = await handle.summary();
      if (seq !== inspectSeq) return;
      if (!detail) {
        renderInspectorNotice(
          "No cached snapshot found",
          `Zone ${zoneName || cleanZoneId} is within your grant, but no cached snapshot exists yet. Click Sync from Cloudflare to populate it.`,
        );
      } else {
        renderZoneDetail(detail);
      }
    } catch (err) {
      if (seq !== inspectSeq) return;
      renderInspectorError(target, err);
    } finally {
      handle?.[Symbol.dispose]?.();
    }
  }

  onInspectWorker = inspectWorker;
  onInspectZone = inspectZone;

  async function runSync() {
    if (state.syncing) return;
    if (!env.CLOUDFLARE) {
      flToast({
        title: "CLOUDFLARE binding unavailable",
        description: "The CLOUDFLARE Gatekeeper binding is not available to your account in this database.",
        variant: "error",
      });
      return;
    }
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
  els.inspectorCloseBtn.addEventListener("click", () => els.inspectorDialog.close());
  els.inspectorDialog.addEventListener("fl-close", () => {
    inspectSeq++;
  });
  els.inspectorRetryBtn.addEventListener("click", () => {
    const target = state.inspectTarget;
    if (!target) return;
    if (target.kind === "worker") {
      void inspectWorker(target);
    } else {
      void inspectZone(target);
    }
  });
  els.inspectorRequestBtn.addEventListener("click", async () => {
    const target = state.inspectTarget;
    if (!target) return;
    const ok = await requestCloudflareAccess(
      target.kind === "worker"
        ? {
            reason: `Inspect Cloudflare Worker ${target.scriptName} in account ${target.accountId}`,
            resource: { kind: "worker", label: "Cloudflare Worker" },
          }
        : {
            reason: `Inspect Cloudflare DNS Zone ${target.zoneName || target.zoneId}`,
            resource: { kind: "zone", label: "Cloudflare Zone" },
          },
    );
    if (ok && els.inspectorDialog.open) {
      if (target.kind === "worker") {
        await inspectWorker(target);
      } else {
        await inspectZone(target);
      }
    }
  });

  await refreshConnectionStatus();
}

boot().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (els.badge) {
    els.badge.className = "fl-badge fl-badge-destructive";
    els.badge.textContent = "Startup Error";
  }
  if (els.syncMeta) {
    els.syncMeta.textContent = "Could not initialize Cloudflare Ops.";
  }
  if (els.bootErrorBanner) {
    els.bootErrorBanner.replaceChildren(
      el("strong", "", "Failed to initialize Cloudflare Ops"),
      el("p", "", msg),
    );
    els.bootErrorBanner.classList.remove("ops-hidden");
  }
  flToast({
    title: "Failed to initialize Cloudflare Ops",
    description: msg,
    variant: "error",
  });
});
