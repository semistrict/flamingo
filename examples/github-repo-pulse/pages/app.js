import { createSiteClient } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

const state = {
  meta: null,
  pulls: [],
  issues: [],
  releases: [],
  grantedRepo: null,
  liveLoaded: false,
  loading: false,
  filter: "",
};

const els = {
  statusBadge: document.getElementById("status-badge"),
  repoLockBadge: document.getElementById("repo-lock-badge"),
  syncMeta: document.getElementById("sync-meta"),
  pickRepoBtn: document.getElementById("pick-repo-btn"),
  refreshLiveBtn: document.getElementById("refresh-live-btn"),
  scopeBanner: document.getElementById("scope-banner"),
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

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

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

function renderLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) return `<span class="pulse-subtitle">—</span>`;
  return `<span class="pulse-labels">${labels
    .slice(0, 4)
    .map((label) => {
      const name = typeof label === "string" ? label : label?.name ?? "";
      const cls = /bug|security/i.test(name)
        ? "fl-badge-destructive"
        : /perf|enhancement|rpc/i.test(name)
          ? "fl-badge-info"
          : "";
      return `<span class="fl-badge ${cls}">${esc(name)}</span>`;
    })
    .join("")}</span>`;
}

function renderTitleCell(title, url) {
  const safe = safeGitHubUrl(url);
  if (!safe) return esc(title);
  return `<button type="button" class="pulse-link-btn" data-open-url="${esc(safe)}">${esc(title)}</button>`;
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
  const pulls = filterItems(state.pulls);
  const issues = filterItems(state.issues);
  const releases = filterItems(state.releases);

  const repo = state.grantedRepo;
  const repoLabel = repo ? repo.label || repo.id : state.meta?.repo || "acme/edge-runtime";

  if (repo) {
    els.repoLockBadge.textContent = `Scoped to ${repo.id}`;
    els.repoLockBadge.classList.remove("pulse-hidden");
    els.scopeBanner.classList.add("pulse-hidden");
    els.statusBadge.className = `fl-badge ${state.liveLoaded ? "fl-badge-success" : "fl-badge-info"}`;
    els.statusBadge.textContent = state.liveLoaded ? "Live GitHub" : "Ready to Sync";
  } else {
    els.repoLockBadge.classList.add("pulse-hidden");
    els.scopeBanner.classList.remove("pulse-hidden");
    els.statusBadge.className = "fl-badge fl-badge-warning";
    els.statusBadge.textContent = "Sample Snapshot";
  }

  els.refreshLiveBtn.disabled = !repo || state.loading;
  els.refreshLiveBtn.textContent = state.loading ? "Refreshing…" : "Refresh live from GitHub";

  if (state.liveLoaded && repo) {
    els.syncMeta.textContent = `${repo.id} · Live GitHub data fetched ${fmtDateTime(state.meta?.lastSyncedAt)}`;
  } else if (repo) {
    els.syncMeta.textContent = `Scoped to ${repo.id} · Click Refresh live from GitHub to load live PRs, issues, and releases.`;
  } else if (state.meta?.lastSyncedAt) {
    els.syncMeta.textContent = `${repoLabel} · Sample snapshot (${fmtDateTime(state.meta.lastSyncedAt)})`;
  }

  // KPI strip
  const draftCount = state.pulls.filter((p) => p.draft).length;
  const readyCount = state.pulls.length - draftCount;
  els.kpiPrs.textContent = String(state.pulls.length);
  els.kpiPrsSub.textContent = `${readyCount} ready · ${draftCount} draft`;

  const bugCount = state.issues.filter((i) =>
    Array.isArray(i.labels) && i.labels.some((l) => /bug/i.test(typeof l === "string" ? l : l?.name ?? "")),
  ).length;
  els.kpiIssues.textContent = String(state.issues.length);
  els.kpiIssuesSub.textContent = `${bugCount} tagged bug`;

  const latest = state.releases[0];
  els.kpiRelease.textContent = latest?.tagName ?? state.meta?.latestReleaseTag ?? "None";
  els.kpiReleaseSub.textContent = latest?.publishedAt
    ? `Published ${fmtDate(latest.publishedAt)}`
    : "No published releases";

  els.kpiScope.textContent = repo ? "1 Repo" : "Sample";
  els.kpiScopeSub.textContent = repo ? `/repos/${repo.id}/*` : "Pick a repo to enforce";

  // Open PRs table
  els.panelPulls.innerHTML = renderTable(
    ["#", "Pull Request", "Author", "Labels", "State", "Updated"],
    pulls.map((pr) => [
      `<span class="pulse-mono">#${esc(pr.number)}</span>`,
      renderTitleCell(pr.title, pr.url),
      `<span class="pulse-mono">@${esc(pr.author)}</span>`,
      renderLabels(pr.labels),
      pr.draft
        ? `<span class="fl-badge">Draft</span>`
        : `<span class="fl-badge fl-badge-success">Open</span>`,
      `<span class="pulse-mono">${esc(fmtDate(pr.updatedAt))}</span>`,
    ]),
    "No open pull requests",
    repo ? `No open PRs found in ${repo.id}.` : "Sample pull requests will appear here.",
  );

  // Triage Issues table
  els.panelIssues.innerHTML = renderTable(
    ["#", "Issue", "Author", "Labels", "Comments", "Updated"],
    issues.map((issue) => [
      `<span class="pulse-mono">#${esc(issue.number)}</span>`,
      renderTitleCell(issue.title, issue.url),
      `<span class="pulse-mono">@${esc(issue.author)}</span>`,
      renderLabels(issue.labels),
      `<span class="pulse-mono">${esc(issue.comments ?? 0)}</span>`,
      `<span class="pulse-mono">${esc(fmtDate(issue.updatedAt))}</span>`,
    ]),
    "No open issues",
    repo ? `No open triage issues found in ${repo.id}.` : "Sample issues will appear here.",
  );

  // Releases table
  els.panelReleases.innerHTML = renderTable(
    ["Tag", "Release", "Author", "Channel", "Published"],
    releases.map((rel) => [
      `<span class="pulse-mono">${esc(rel.tagName)}</span>`,
      renderTitleCell(rel.name || rel.tagName, rel.url),
      `<span class="pulse-mono">@${esc(rel.author)}</span>`,
      rel.prerelease
        ? `<span class="fl-badge fl-badge-warning">Pre-release</span>`
        : `<span class="fl-badge fl-badge-success">Stable</span>`,
      `<span class="pulse-mono">${esc(fmtDate(rel.publishedAt))}</span>`,
    ]),
    "No releases published",
    repo ? `No GitHub releases published yet for ${repo.id}.` : "Sample releases will appear here.",
  );
}

async function boot() {
  const { db, site } = await createSiteClient();
  const github = site.apis.open("github");

  els.viewerPill.textContent = `Signed in as ${site.viewer?.name ?? site.viewer?.uid ?? "Member"}`;

  function syncGrantedRepo(status) {
    const repo = Array.isArray(status?.resources)
      ? status.resources.find((r) => r.kind === "repo") ?? null
      : null;
    const changed = repo?.id !== state.grantedRepo?.id;
    state.grantedRepo = repo;
    if (changed) state.liveLoaded = false;
  }

  async function refreshApiStatus() {
    try {
      const apis = await site.apis.list();
      const status = apis.find((a) => a.id === "github");
      syncGrantedRepo(status);
      render();
    } catch (err) {
      flToast({
        title: "Unable to check GitHub status",
        description: err instanceof Error ? err.message : String(err),
        variant: "warning",
      });
    }
  }

  async function fetchLiveFromGitHub() {
    const repo = state.grantedRepo;
    if (!repo || state.loading) return;
    state.loading = true;
    render();
    try {
      const base = `https://api.github.com/repos/${repo.id}`;
      const [pullsRes, issuesRes, releasesRes] = await Promise.all([
        github.fetch(`${base}/pulls?state=open&per_page=20`),
        github.fetch(`${base}/issues?state=open&per_page=25`),
        github.fetch(`${base}/releases?per_page=10`),
      ]);

      if (!pullsRes.ok) {
        throw new Error(`GitHub PR request returned HTTP ${pullsRes.status}`);
      }
      if (!issuesRes.ok) {
        throw new Error(`GitHub issues request returned HTTP ${issuesRes.status}`);
      }
      if (!releasesRes.ok) {
        throw new Error(`GitHub releases request returned HTTP ${releasesRes.status}`);
      }

      const [rawPulls, rawIssues, rawReleases] = await Promise.all([
        pullsRes.json(),
        issuesRes.json(),
        releasesRes.json(),
      ]);

      state.pulls = (Array.isArray(rawPulls) ? rawPulls : []).map((pr) => ({
        number: pr.number,
        title: pr.title ?? "Untitled PR",
        author: pr.user?.login ?? "unknown",
        draft: Boolean(pr.draft),
        labels: Array.isArray(pr.labels) ? pr.labels.map((l) => l.name).filter(Boolean) : [],
        updatedAt: pr.updated_at ?? pr.created_at ?? null,
        url: pr.html_url ?? null,
      }));

      state.issues = (Array.isArray(rawIssues) ? rawIssues : [])
        .filter((item) => !item.pull_request)
        .map((issue) => ({
          number: issue.number,
          title: issue.title ?? "Untitled issue",
          author: issue.user?.login ?? "unknown",
          labels: Array.isArray(issue.labels) ? issue.labels.map((l) => l.name).filter(Boolean) : [],
          comments: Number(issue.comments ?? 0),
          updatedAt: issue.updated_at ?? issue.created_at ?? null,
          url: issue.html_url ?? null,
        }));

      state.releases = (Array.isArray(rawReleases) ? rawReleases : []).map((rel) => ({
        tagName: rel.tag_name ?? "untagged",
        name: rel.name || rel.tag_name || "Release",
        author: rel.author?.login ?? "release-bot",
        prerelease: Boolean(rel.prerelease),
        publishedAt: rel.published_at ?? rel.created_at ?? null,
        url: rel.html_url ?? null,
      }));

      state.liveLoaded = true;
      state.meta = {
        ...(state.meta ?? {}),
        repo: repo.id,
        demoMode: false,
        lastSyncedAt: new Date().toISOString(),
        lastSyncedBy: site.viewer?.name ?? site.viewer?.uid ?? "Member",
      };

      flToast({
        title: `Synced ${repo.id}`,
        description: `${state.pulls.length} open PRs, ${state.issues.length} issues, ${state.releases.length} releases.`,
        variant: "success",
      });
    } catch (err) {
      flToast({
        title: "GitHub refresh failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "error",
      });
    } finally {
      state.loading = false;
      render();
    }
  }

  async function pickRepository() {
    try {
      if (typeof github.requestAccess === "function") {
        const status = await github.requestAccess({
          reason: "Read open PRs, issues, and releases for one repository",
          resource: { kind: "repo", label: "GitHub Repository" },
        });
        syncGrantedRepo(status);
      } else {
        await github.connect();
        await refreshApiStatus();
      }
      render();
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

  // Subscribe to Day-1 seeded collections (replaced automatically once live GitHub data is fetched).
  db.collection("pulse_meta").live({ limit: 5 }).subscribe(({ records }) => {
    if (state.liveLoaded) return;
    const latest = records.find((r) => r.id === "latest");
    if (latest) state.meta = latest.data;
    render();
  });
  db.collection("pulse_pulls").live({ limit: 50 }).subscribe(({ records }) => {
    if (state.liveLoaded) return;
    state.pulls = records
      .map((r) => r.data)
      .sort((a, b) => Number(b.number ?? 0) - Number(a.number ?? 0));
    render();
  });
  db.collection("pulse_issues").live({ limit: 50 }).subscribe(({ records }) => {
    if (state.liveLoaded) return;
    state.issues = records
      .map((r) => r.data)
      .sort((a, b) => Number(b.number ?? 0) - Number(a.number ?? 0));
    render();
  });
  db.collection("pulse_releases").live({ limit: 25 }).subscribe(({ records }) => {
    if (state.liveLoaded) return;
    state.releases = records
      .map((r) => r.data)
      .sort((a, b) => String(b.publishedAt ?? "").localeCompare(String(a.publishedAt ?? "")));
    render();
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

  await refreshApiStatus();
  if (state.grantedRepo) {
    await fetchLiveFromGitHub();
  }
}

void boot();
