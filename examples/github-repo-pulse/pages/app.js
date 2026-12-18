import { createSiteClient } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

const state = {
  sample: {
    meta: null,
    pulls: [],
    issues: [],
    releases: [],
  },
  liveMeta: null,
  repoInfo: null,
  pulls: [],
  issues: [],
  releases: [],
  approvedRepos: [],
  grantedRepo: null,
  liveLoaded: false,
  liveError: null,
  bootError: null,
  loading: false,
  filter: "",
};

const els = {
  statusBadge: document.getElementById("status-badge"),
  repoLockBadge: document.getElementById("repo-lock-badge"),
  syncMeta: document.getElementById("sync-meta"),
  repoSelect: document.getElementById("repo-select"),
  pickRepoBtn: document.getElementById("pick-repo-btn"),
  refreshLiveBtn: document.getElementById("refresh-live-btn"),
  scopeBanner: document.getElementById("scope-banner"),
  errorBanner: document.getElementById("error-banner"),
  kpiPrs: document.getElementById("kpi-prs"),
  kpiPrsSub: document.getElementById("kpi-prs-sub"),
  kpiIssues: document.getElementById("kpi-issues"),
  kpiIssuesSub: document.getElementById("kpi-issues-sub"),
  kpiRelease: document.getElementById("kpi-release"),
  kpiReleaseSub: document.getElementById("kpi-release-sub"),
  kpiScope: document.getElementById("kpi-scope"),
  kpiScopeSub: document.getElementById("kpi-scope-sub"),
  panelPulls: document.getElementById("panel-pulls"),
  panelIssues: document.getElementById("panel-issues"),
  panelReleases: document.getElementById("panel-releases"),
  filterInput: document.getElementById("filter-input"),
  viewerPill: document.getElementById("viewer-pill"),
};

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function fmtDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function safeGitHubUrl(url) {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "github.com" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function filterItems(items) {
  const q = state.filter.trim().toLowerCase();
  if (!q) return items;
  return items.filter((item) => JSON.stringify(item).toLowerCase().includes(q));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function buildLabelsCell(labels) {
  if (!Array.isArray(labels) || labels.length === 0) {
    return el("span", "pulse-subtitle", "—");
  }
  const wrap = el("span", "pulse-labels");
  for (const label of labels.slice(0, 4)) {
    const name = typeof label === "string" ? label : label?.name ?? "";
    if (!name) continue;
    const variant = /bug|security/i.test(name)
      ? " fl-badge-destructive"
      : /perf|enhancement|rpc/i.test(name)
        ? " fl-badge-info"
        : "";
    wrap.appendChild(el("span", `fl-badge${variant}`, name));
  }
  if (wrap.childElementCount === 0) {
    return el("span", "pulse-subtitle", "—");
  }
  return wrap;
}

function buildTitleCell(title, url) {
  const safe = safeGitHubUrl(url);
  if (!safe) {
    return document.createTextNode(String(title ?? ""));
  }
  const btn = el("button", "pulse-link-btn", title);
  btn.type = "button";
  btn.dataset.openUrl = safe;
  return btn;
}

function buildEmptyNode(title, desc) {
  const wrap = el("div", "fl-empty");
  wrap.append(el("strong", "", title), el("p", "", desc));
  return wrap;
}

function renderTableInto(container, headers, rows, emptyTitle, emptyDesc) {
  if (rows.length === 0) {
    container.classList.remove("fl-table-wrap");
    container.replaceChildren(buildEmptyNode(emptyTitle, emptyDesc));
    return;
  }
  container.classList.add("fl-table-wrap");
  const table = el("table", "fl-table");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const heading of headers) {
    headRow.appendChild(el("th", "", heading));
  }
  thead.appendChild(headRow);

  const tbody = document.createElement("tbody");
  for (const cols of rows) {
    const tr = document.createElement("tr");
    for (const col of cols) {
      const td = document.createElement("td");
      if (col instanceof Node) {
        td.appendChild(col);
      } else {
        td.textContent = String(col ?? "");
      }
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.append(thead, tbody);
  container.replaceChildren(table);
}

function renderRepoSelector() {
  const showSelect = state.approvedRepos.length > 1;
  els.repoSelect.classList.toggle("pulse-hidden", !showSelect);
  if (!showSelect) return;

  const existing = [...els.repoSelect.querySelectorAll("fl-option")].map((opt) => opt.getAttribute("value"));
  const nextIds = state.approvedRepos.map((r) => r.id);
  if (JSON.stringify(existing) !== JSON.stringify(nextIds)) {
    const options = state.approvedRepos.map((repo) => {
      const opt = document.createElement("fl-option");
      opt.setAttribute("value", repo.id);
      opt.textContent = repo.label || repo.id;
      return opt;
    });
    els.repoSelect.replaceChildren(...options);
  }
  if (state.grantedRepo && els.repoSelect.value !== state.grantedRepo.id) {
    els.repoSelect.value = state.grantedRepo.id;
  }
}

function renderErrorBanner(heading, detail) {
  if (!els.errorBanner) return;
  if (!heading) {
    els.errorBanner.replaceChildren();
    els.errorBanner.classList.add("pulse-hidden");
    return;
  }
  const nodes = [el("strong", "", heading)];
  if (detail) nodes.push(el("p", "", detail));
  els.errorBanner.replaceChildren(...nodes);
  els.errorBanner.classList.remove("pulse-hidden");
}

function render() {
  renderRepoSelector();

  const repo = state.grantedRepo;
  const activePulls = repo ? state.pulls : state.sample.pulls;
  const activeIssues = repo ? state.issues : state.sample.issues;
  const activeReleases = repo ? state.releases : state.sample.releases;
  const activeMeta = repo ? state.liveMeta : state.sample.meta;

  const pulls = filterItems(activePulls);
  const issues = filterItems(activeIssues);
  const releases = filterItems(activeReleases);

  const repoLabel = repo ? repo.label || repo.id : activeMeta?.repo || "acme/edge-runtime";

  if (state.bootError) {
    renderErrorBanner("Failed to initialize GitHub Repo Pulse", state.bootError);
  } else if (repo && state.liveError) {
    renderErrorBanner(`Live GitHub fetch failed for ${repo.id}`, state.liveError);
  } else {
    renderErrorBanner(null, null);
  }

  if (repo) {
    els.repoLockBadge.textContent = `Scoped to ${repo.id}`;
    els.repoLockBadge.classList.remove("pulse-hidden");
    els.scopeBanner.classList.add("pulse-hidden");
    if (state.liveLoaded) {
      els.statusBadge.className = "fl-badge fl-badge-success";
      els.statusBadge.textContent = "Live via GITHUB";
    } else if (state.loading) {
      els.statusBadge.className = "fl-badge fl-badge-info";
      els.statusBadge.textContent = "Syncing…";
    } else if (state.liveError) {
      els.statusBadge.className = "fl-badge fl-badge-destructive";
      els.statusBadge.textContent = "Live Fetch Failed";
    } else {
      els.statusBadge.className = "fl-badge fl-badge-info";
      els.statusBadge.textContent = "Ready to Sync";
    }
  } else {
    els.repoLockBadge.classList.add("pulse-hidden");
    els.scopeBanner.classList.remove("pulse-hidden");
    els.statusBadge.className = "fl-badge fl-badge-warning";
    els.statusBadge.textContent = "Sample Snapshot";
  }

  els.refreshLiveBtn.disabled = !repo || state.loading;
  els.refreshLiveBtn.textContent = state.loading ? "Refreshing…" : "Refresh live from GitHub";

  if (state.liveLoaded && repo) {
    const infoParts = [repo.id];
    if (state.repoInfo?.defaultBranch) infoParts.push(`branch ${state.repoInfo.defaultBranch}`);
    if (typeof state.repoInfo?.stars === "number") infoParts.push(`${state.repoInfo.stars.toLocaleString()} stars`);
    if (state.repoInfo?.private === true) infoParts.push("private");
    infoParts.push(`Synced via env.GITHUB ${fmtDateTime(activeMeta?.lastSyncedAt)}`);
    els.syncMeta.textContent = infoParts.join(" · ");
  } else if (repo && state.loading) {
    els.syncMeta.textContent = `Scoped to ${repo.id} · Fetching live PRs, issues, and releases through env.GITHUB…`;
  } else if (repo && state.liveError) {
    els.syncMeta.textContent = `Scoped to ${repo.id} · Live GitHub fetch failed. Click Refresh live from GitHub to retry.`;
  } else if (repo) {
    els.syncMeta.textContent = `Scoped to ${repo.id} · Click Refresh live from GitHub to load live PRs, issues, and releases through env.GITHUB.`;
  } else if (activeMeta?.lastSyncedAt) {
    els.syncMeta.textContent = `${repoLabel} · Sample snapshot (${fmtDateTime(activeMeta.lastSyncedAt)})`;
  }

  // KPI strip (never display sample counts when scoped to a live granted repo that has not loaded)
  const hasKpiData = !repo || state.liveLoaded;
  if (hasKpiData) {
    const draftCount = activePulls.filter((p) => p.draft).length;
    const readyCount = activePulls.length - draftCount;
    els.kpiPrs.textContent = String(activePulls.length);
    els.kpiPrsSub.textContent = `${readyCount} ready · ${draftCount} draft`;

    const bugCount = activeIssues.filter((i) =>
      Array.isArray(i.labels) && i.labels.some((l) => /bug/i.test(typeof l === "string" ? l : l?.name ?? "")),
    ).length;
    els.kpiIssues.textContent = String(activeIssues.length);
    els.kpiIssuesSub.textContent = `${bugCount} tagged bug`;

    const latest = activeReleases[0];
    els.kpiRelease.textContent = latest?.tagName ?? activeMeta?.latestReleaseTag ?? "None";
    els.kpiReleaseSub.textContent = latest?.publishedAt
      ? `Published ${fmtDate(latest.publishedAt)}`
      : "No published releases";
  } else {
    const pendingSub = state.loading ? "Loading live data…" : state.liveError ? "Live fetch failed" : "Not synced yet";
    els.kpiPrs.textContent = "—";
    els.kpiPrsSub.textContent = pendingSub;
    els.kpiIssues.textContent = "—";
    els.kpiIssuesSub.textContent = pendingSub;
    els.kpiRelease.textContent = "—";
    els.kpiReleaseSub.textContent = pendingSub;
  }

  els.kpiScope.textContent = repo
    ? state.approvedRepos.length > 1
      ? `${state.approvedRepos.length} Repos`
      : "1 Repo"
    : "Sample";
  els.kpiScopeSub.textContent = repo ? `env.GITHUB.openRepo("${repo.id}")` : "Pick a repo to enforce";

  function emptyStateFor(kindLabel, defaultTitle, defaultLiveDesc, defaultSampleDesc) {
    if (!repo) return [defaultTitle, defaultSampleDesc];
    if (!state.liveLoaded) {
      if (state.loading) {
        return [`Loading ${kindLabel}…`, `Fetching live ${kindLabel} for ${repo.id} through env.GITHUB.`];
      }
      if (state.liveError) {
        return [
          "Live GitHub fetch failed",
          `Could not load ${kindLabel} for ${repo.id}. Click Refresh live from GitHub to retry.`,
        ];
      }
      return [
        "Live repository not synced yet",
        `Click Refresh live from GitHub to load ${kindLabel} for ${repo.id}.`,
      ];
    }
    return [defaultTitle, defaultLiveDesc];
  }

  const [pullsEmptyTitle, pullsEmptyDesc] = emptyStateFor(
    "pull requests",
    "No open pull requests",
    `No open PRs found in ${repo?.id ?? ""}.`,
    "Sample pull requests will appear here.",
  );
  const [issuesEmptyTitle, issuesEmptyDesc] = emptyStateFor(
    "issues",
    "No open issues",
    `No open triage issues found in ${repo?.id ?? ""}.`,
    "Sample issues will appear here.",
  );
  const [releasesEmptyTitle, releasesEmptyDesc] = emptyStateFor(
    "releases",
    "No releases published",
    `No GitHub releases published yet for ${repo?.id ?? ""}.`,
    "Sample releases will appear here.",
  );

  // Open PRs table
  renderTableInto(
    els.panelPulls,
    ["#", "Pull Request", "Author", "Labels", "State", "Updated"],
    pulls.map((pr) => [
      el("span", "pulse-mono", `#${pr.number}`),
      buildTitleCell(pr.title, pr.url),
      el("span", "pulse-mono", `@${pr.author}`),
      buildLabelsCell(pr.labels),
      pr.draft ? el("span", "fl-badge", "Draft") : el("span", "fl-badge fl-badge-success", "Open"),
      el("span", "pulse-mono", fmtDate(pr.updatedAt)),
    ]),
    pullsEmptyTitle,
    pullsEmptyDesc,
  );

  // Triage Issues table
  renderTableInto(
    els.panelIssues,
    ["#", "Issue", "Author", "Labels", "Comments", "Updated"],
    issues.map((issue) => [
      el("span", "pulse-mono", `#${issue.number}`),
      buildTitleCell(issue.title, issue.url),
      el("span", "pulse-mono", `@${issue.author}`),
      buildLabelsCell(issue.labels),
      el("span", "pulse-mono", String(issue.comments ?? 0)),
      el("span", "pulse-mono", fmtDate(issue.updatedAt)),
    ]),
    issuesEmptyTitle,
    issuesEmptyDesc,
  );

  // Releases table
  renderTableInto(
    els.panelReleases,
    ["Tag", "Release", "Author", "Channel", "Published"],
    releases.map((rel) => [
      el("span", "pulse-mono", rel.tagName),
      buildTitleCell(rel.name || rel.tagName, rel.url),
      el("span", "pulse-mono", `@${rel.author}`),
      rel.prerelease
        ? el("span", "fl-badge fl-badge-warning", "Pre-release")
        : el("span", "fl-badge fl-badge-success", "Stable"),
      el("span", "pulse-mono", fmtDate(rel.publishedAt)),
    ]),
    releasesEmptyTitle,
    releasesEmptyDesc,
  );
}

async function boot() {
  const { db, site } = await createSiteClient();
  const env = await db.env();
  const githubApi = site.apis.open("github");
  let fetchSeq = 0;

  els.viewerPill.textContent = `Signed in as ${site.viewer?.name ?? site.viewer?.uid ?? "Member"}`;

  function normalizeRepos(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label = typeof item?.label === "string" && item.label.trim().length > 0 ? item.label.trim() : id;
      out.push({ id, label });
    }
    return out;
  }

  function clearLiveRepoData() {
    fetchSeq++;
    state.pulls = [];
    state.issues = [];
    state.releases = [];
    state.repoInfo = null;
    state.liveMeta = null;
    state.liveLoaded = false;
    state.liveError = null;
    state.loading = false;
  }

  function syncApprovedRepos(repos) {
    const normalized = normalizeRepos(repos);
    state.approvedRepos = normalized;
    const prevId = state.grantedRepo?.id ?? null;
    const next = normalized.find((r) => r.id === prevId) ?? normalized[0] ?? null;
    const changed = next?.id !== prevId;
    state.grantedRepo = next;
    if (changed) {
      clearLiveRepoData();
    }
  }

  async function refreshApprovedRepos() {
    try {
      const [bindingRepos, apis] = await Promise.all([
        env.GITHUB ? env.GITHUB.listApprovedRepos() : Promise.resolve([]),
        site.apis.list().catch(() => []),
      ]);
      const apiStatus = apis.find((a) => a.id === "github");
      const apiRepos =
        apiStatus?.grantState === "ready" && Array.isArray(apiStatus.resources)
          ? apiStatus.resources.filter((r) => r.kind === "repo")
          : [];
      const approved =
        Array.isArray(bindingRepos) && bindingRepos.length > 0 ? bindingRepos : apiRepos;
      syncApprovedRepos(approved);
      render();
    } catch (err) {
      flToast({
        title: "Unable to check approved GitHub repositories",
        description: err instanceof Error ? err.message : String(err),
        variant: "warning",
      });
    }
  }

  async function fetchLiveFromGitHub() {
    const repo = state.grantedRepo;
    if (!repo) return;
    const targetRepoId = repo.id;
    const seq = ++fetchSeq;

    if (!env.GITHUB) {
      const msg = "The GITHUB binding is not available to your account in this database.";
      state.liveError = msg;
      state.loading = false;
      render();
      flToast({
        title: "GITHUB Gatekeeper binding unavailable",
        description: msg,
        variant: "error",
      });
      return;
    }

    state.loading = true;
    state.liveError = null;
    render();

    let repoHandle = null;
    try {
      repoHandle = await env.GITHUB.openRepo(targetRepoId);
      if (seq !== fetchSeq || state.grantedRepo?.id !== targetRepoId) return;

      const [info, pulls, issues, releases] = await Promise.all([
        repoHandle.info(),
        repoHandle.pullRequests("open"),
        repoHandle.issues("open"),
        repoHandle.releases(10),
      ]);
      if (seq !== fetchSeq || state.grantedRepo?.id !== targetRepoId) return;

      state.repoInfo = info ?? null;
      state.pulls = Array.isArray(pulls) ? pulls : [];
      state.issues = Array.isArray(issues) ? issues : [];
      state.releases = Array.isArray(releases) ? releases : [];
      state.liveLoaded = true;
      state.liveError = null;
      state.liveMeta = {
        repo: info?.fullName || targetRepoId,
        demoMode: false,
        lastSyncedAt: new Date().toISOString(),
        lastSyncedBy: site.viewer?.name ?? site.viewer?.uid ?? "Member",
      };

      flToast({
        title: `Synced ${info?.fullName || targetRepoId}`,
        description: `${state.pulls.length} open PRs, ${state.issues.length} issues, ${state.releases.length} releases via env.GITHUB.`,
        variant: "success",
      });
    } catch (err) {
      if (seq !== fetchSeq || state.grantedRepo?.id !== targetRepoId) return;
      const msg = err instanceof Error ? err.message : String(err);
      state.liveError = msg;
      flToast({
        title: "GitHub refresh failed",
        description: msg,
        variant: "error",
      });
    } finally {
      repoHandle?.[Symbol.dispose]?.();
      if (seq === fetchSeq) {
        state.loading = false;
        render();
      }
    }
  }

  async function pickRepository() {
    try {
      if (typeof githubApi.requestAccess === "function") {
        const status = await githubApi.requestAccess({
          reason: "Read open PRs, issues, and releases for one repository",
          resource: { kind: "repo", label: "Repository" },
        });
        if (Array.isArray(status?.resources)) {
          const picked = status.resources.filter((r) => r.kind === "repo");
          if (picked.length > 0) syncApprovedRepos(picked);
        }
      } else {
        await githubApi.connect();
      }
      await refreshApprovedRepos();
      if (state.grantedRepo) {
        await fetchLiveFromGitHub();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        flToast({
          title: "Could not pick GitHub repository",
          description: msg,
          variant: "warning",
        });
      }
    }
  }

  // Subscribe to Day-1 seeded collections (shown only when no live repository grant is active).
  db.collection("pulse_meta").live({ limit: 5 }).subscribe(({ records }) => {
    const latest = records.find((r) => r.id === "latest");
    if (latest) state.sample.meta = latest.data;
    if (!state.grantedRepo) render();
  });
  db.collection("pulse_pulls").live({ limit: 50 }).subscribe(({ records }) => {
    state.sample.pulls = records
      .map((r) => r.data)
      .sort((a, b) => Number(b.number ?? 0) - Number(a.number ?? 0));
    if (!state.grantedRepo) render();
  });
  db.collection("pulse_issues").live({ limit: 50 }).subscribe(({ records }) => {
    state.sample.issues = records
      .map((r) => r.data)
      .sort((a, b) => Number(b.number ?? 0) - Number(a.number ?? 0));
    if (!state.grantedRepo) render();
  });
  db.collection("pulse_releases").live({ limit: 25 }).subscribe(({ records }) => {
    state.sample.releases = records
      .map((r) => r.data)
      .sort((a, b) => String(b.publishedAt ?? "").localeCompare(String(a.publishedAt ?? "")));
    if (!state.grantedRepo) render();
  });

  els.repoSelect.addEventListener("change", (event) => {
    const selectedId = event.target.value || "";
    const match = state.approvedRepos.find((r) => r.id === selectedId);
    if (match && match.id !== state.grantedRepo?.id) {
      state.grantedRepo = match;
      clearLiveRepoData();
      render();
      void fetchLiveFromGitHub();
    }
  });
  els.pickRepoBtn.addEventListener("click", () => void pickRepository());
  els.refreshLiveBtn.addEventListener("click", () => void fetchLiveFromGitHub());
  els.filterInput.addEventListener("input", (event) => {
    state.filter = event.target.value || "";
    render();
  });
  document.addEventListener("click", (event) => {
    const btn = event.target instanceof Element ? event.target.closest("[data-open-url]") : null;
    if (!btn) return;
    const url = safeGitHubUrl(btn.getAttribute("data-open-url"));
    if (url) void site.open(url);
  });

  await refreshApprovedRepos();
  if (state.grantedRepo) {
    await fetchLiveFromGitHub();
  }
}

boot().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  state.bootError = msg;
  if (els.statusBadge) {
    els.statusBadge.className = "fl-badge fl-badge-destructive";
    els.statusBadge.textContent = "Startup Error";
  }
  if (els.syncMeta) {
    els.syncMeta.textContent = "Could not initialize GitHub Repo Pulse.";
  }
  renderErrorBanner("Failed to initialize GitHub Repo Pulse", msg);
  flToast({
    title: "Failed to initialize GitHub Repo Pulse",
    description: msg,
    variant: "error",
  });
});
