import { createSiteClient } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";

const SAMPLE_REPOS = [
  "cloudflare/workerd",
  "cloudflare/workers-sdk",
  "vitejs/vite",
];

const REPO_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;

const state = {
  sample: { meta: null, pulls: [], issues: [], releases: [] },
  connected: false,
  repos: [...SAMPLE_REPOS],
  activeRepo: "",
  repoInfo: null,
  liveMeta: null,
  pulls: [],
  issues: [],
  releases: [],
  liveLoaded: false,
  liveError: null,
  bootError: null,
  loading: false,
  filter: "",
};

const els = {
  statusBadge: document.getElementById("status-badge"),
  repoBadge: document.getElementById("repo-badge"),
  syncMeta: document.getElementById("sync-meta"),
  repoForm: document.getElementById("repo-form"),
  repoSelect: document.getElementById("repo-select"),
  repoInput: document.getElementById("repo-input"),
  connectBtn: document.getElementById("connect-btn"),
  refreshLiveBtn: document.getElementById("refresh-live-btn"),
  connectBanner: document.getElementById("connect-banner"),
  errorBanner: document.getElementById("error-banner"),
  kpiPrs: document.getElementById("kpi-prs"),
  kpiPrsSub: document.getElementById("kpi-prs-sub"),
  kpiIssues: document.getElementById("kpi-issues"),
  kpiIssuesSub: document.getElementById("kpi-issues-sub"),
  kpiRelease: document.getElementById("kpi-release"),
  kpiReleaseSub: document.getElementById("kpi-release-sub"),
  kpiRepo: document.getElementById("kpi-repo"),
  kpiRepoSub: document.getElementById("kpi-repo-sub"),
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

function parseRepoSlug(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\/+$/, "");
  if (!REPO_RE.test(cleaned)) return null;
  const [owner, repo] = cleaned.split("/");
  return { owner, repo, fullName: `${owner}/${repo}` };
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
  if (!Array.isArray(labels) || labels.length === 0) return el("span", "pulse-subtitle", "—");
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
  return wrap.childElementCount > 0 ? wrap : el("span", "pulse-subtitle", "—");
}

function buildTitleCell(title, url) {
  const safe = safeGitHubUrl(url);
  if (!safe) return document.createTextNode(String(title ?? ""));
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

function renderRepoSelector() {
  const existing = [...els.repoSelect.querySelectorAll("fl-option")].map((opt) => opt.getAttribute("value"));
  if (JSON.stringify(existing) !== JSON.stringify(state.repos)) {
    const options = state.repos.map((fullName) => {
      const opt = document.createElement("fl-option");
      opt.setAttribute("value", fullName);
      opt.textContent = fullName;
      return opt;
    });
    els.repoSelect.replaceChildren(...options);
  }
  if (state.activeRepo && state.repos.includes(state.activeRepo) && els.repoSelect.value !== state.activeRepo) {
    els.repoSelect.value = state.activeRepo;
  }
}

function renderErrorBanner(heading, detail) {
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

  const live = state.connected;
  const activePulls = live ? state.pulls : state.sample.pulls;
  const activeIssues = live ? state.issues : state.sample.issues;
  const activeReleases = live ? state.releases : state.sample.releases;
  const activeMeta = live ? state.liveMeta : state.sample.meta;

  const pulls = filterItems(activePulls);
  const issues = filterItems(activeIssues);
  const releases = filterItems(activeReleases);

  const repoLabel = live ? state.activeRepo || "Select a repo" : activeMeta?.repo || "acme/edge-runtime";

  if (state.bootError) {
    renderErrorBanner("Failed to initialize GitHub Repo Pulse", state.bootError);
  } else if (live && state.liveError) {
    renderErrorBanner(`Live GitHub fetch failed for ${state.activeRepo}`, state.liveError);
  } else {
    renderErrorBanner(null, null);
  }

  els.connectBanner.classList.toggle("pulse-hidden", live);
  els.connectBtn.textContent = live ? "GitHub Connected" : "Connect GitHub";
  els.connectBtn.className = live ? "fl-btn fl-btn-secondary fl-btn-sm" : "fl-btn fl-btn-primary fl-btn-sm";

  if (live) {
    if (state.activeRepo) {
      els.repoBadge.textContent = state.activeRepo;
      els.repoBadge.classList.remove("pulse-hidden");
    } else {
      els.repoBadge.classList.add("pulse-hidden");
    }
    if (state.liveLoaded) {
      els.statusBadge.className = "fl-badge fl-badge-success";
      els.statusBadge.textContent = "Live";
    } else if (state.loading) {
      els.statusBadge.className = "fl-badge fl-badge-info";
      els.statusBadge.textContent = "Loading…";
    } else if (state.liveError) {
      els.statusBadge.className = "fl-badge fl-badge-destructive";
      els.statusBadge.textContent = "Fetch Failed";
    } else {
      els.statusBadge.className = "fl-badge fl-badge-info";
      els.statusBadge.textContent = "Connected";
    }
  } else {
    els.repoBadge.classList.add("pulse-hidden");
    els.statusBadge.className = "fl-badge fl-badge-warning";
    els.statusBadge.textContent = "Sample Snapshot";
  }

  els.refreshLiveBtn.disabled = !live || state.loading;
  els.refreshLiveBtn.textContent = state.loading ? "Loading…" : "Load repo";

  if (live && state.liveLoaded) {
    const infoParts = [state.activeRepo];
    if (state.repoInfo?.default_branch) infoParts.push(`branch ${state.repoInfo.default_branch}`);
    if (typeof state.repoInfo?.stargazers_count === "number") {
      infoParts.push(`${state.repoInfo.stargazers_count.toLocaleString()} stars`);
    }
    if (state.repoInfo?.private === true) infoParts.push("private");
    infoParts.push(`Updated ${fmtDateTime(activeMeta?.lastSyncedAt)}`);
    els.syncMeta.textContent = infoParts.join(" · ");
  } else if (live && state.loading) {
    els.syncMeta.textContent = `Fetching live PRs, issues, and releases for ${state.activeRepo}…`;
  } else if (live && state.liveError) {
    els.syncMeta.textContent = `Could not fetch ${state.activeRepo}. Enter another owner/repo or click Load repo to retry.`;
  } else if (live) {
    els.syncMeta.textContent = "Enter any owner/repo or pick a repository above to fetch live GitHub activity.";
  } else if (activeMeta?.lastSyncedAt) {
    els.syncMeta.textContent = `${repoLabel} · Sample snapshot (${fmtDateTime(activeMeta.lastSyncedAt)})`;
  }

  const hasKpiData = !live || state.liveLoaded;
  if (hasKpiData) {
    const draftCount = activePulls.filter((p) => p.draft).length;
    const readyCount = activePulls.length - draftCount;
    els.kpiPrs.textContent = String(activePulls.length);
    els.kpiPrsSub.textContent = `${readyCount} ready · ${draftCount} draft`;

    const bugCount = activeIssues.filter(
      (i) => Array.isArray(i.labels) && i.labels.some((l) => /bug/i.test(typeof l === "string" ? l : l?.name ?? "")),
    ).length;
    els.kpiIssues.textContent = String(activeIssues.length);
    els.kpiIssuesSub.textContent = `${bugCount} tagged bug`;

    const latest = activeReleases[0];
    els.kpiRelease.textContent = latest?.tagName ?? activeMeta?.latestReleaseTag ?? "None";
    els.kpiReleaseSub.textContent = latest?.publishedAt ? `Published ${fmtDate(latest.publishedAt)}` : "No published releases";
  } else {
    const pendingSub = state.loading ? "Loading live data…" : state.liveError ? "Fetch failed" : "Enter owner/repo";
    els.kpiPrs.textContent = "—";
    els.kpiPrsSub.textContent = pendingSub;
    els.kpiIssues.textContent = "—";
    els.kpiIssuesSub.textContent = pendingSub;
    els.kpiRelease.textContent = "—";
    els.kpiReleaseSub.textContent = pendingSub;
  }

  els.kpiRepo.textContent = live ? (state.activeRepo ? state.activeRepo.split("/")[1] : "Ready") : "Sample";
  els.kpiRepoSub.textContent = live ? (state.activeRepo || "Pick a repo") : "Connect GitHub to go live";

  const emptyNote = (kind) =>
    live && !state.liveLoaded
      ? state.loading
        ? [`Loading ${kind}…`, `Fetching live ${kind} for ${state.activeRepo}.`]
        : state.liveError
          ? ["Live GitHub fetch failed", `Could not load ${kind} for ${state.activeRepo}.`]
          : ["Select a repository", `Enter owner/repo above to load live ${kind}.`]
      : [`No ${kind}`, live ? `No ${kind} found in ${state.activeRepo}.` : `Sample ${kind} will appear here.`];

  const [pullsTitle, pullsDesc] = emptyNote("open pull requests");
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
    pullsTitle,
    pullsDesc,
  );

  const [issuesTitle, issuesDesc] = emptyNote("open issues");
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
    issuesTitle,
    issuesDesc,
  );

  const [releasesTitle, releasesDesc] = emptyNote("releases");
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
    releasesTitle,
    releasesDesc,
  );
}

async function boot() {
  const { db, site } = await createSiteClient();
  const githubApi = site.apis.open("github");
  let fetchSeq = 0;

  els.viewerPill.textContent = `Signed in as ${site.viewer?.name ?? site.viewer?.uid ?? "Member"}`;

  async function githubJson(path) {
    const res = await githubApi.fetch(`https://api.github.com${path}`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(body?.message || `GitHub returned HTTP ${res.status}`);
    }
    return body;
  }

  async function loadUserRepos() {
    try {
      const list = await githubJson("/user/repos?sort=updated&per_page=20");
      if (Array.isArray(list) && list.length > 0) {
        const names = list.map((r) => r?.full_name).filter((n) => typeof n === "string" && REPO_RE.test(n));
        if (names.length > 0) {
          state.repos = [...new Set([...names, ...SAMPLE_REPOS])];
          if (!state.activeRepo) {
            state.activeRepo = names[0];
            els.repoInput.value = names[0];
          }
        }
      }
    } catch {
      // Optional convenience list: users can still type any owner/repo manually.
    }
  }

  async function fetchLiveRepo(rawSlug) {
    const parsed = parseRepoSlug(rawSlug ?? els.repoInput.value ?? state.activeRepo);
    if (!parsed) {
      flToast({
        title: "Enter a valid repository",
        description: 'Use the format "owner/repo" (for example, cloudflare/workerd).',
        variant: "warning",
      });
      return;
    }

    const seq = ++fetchSeq;
    state.activeRepo = parsed.fullName;
    els.repoInput.value = parsed.fullName;
    if (!state.repos.includes(parsed.fullName)) {
      state.repos = [parsed.fullName, ...state.repos];
    }
    state.loading = true;
    state.liveError = null;
    render();

    const base = `/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
    try {
      const [info, rawPulls, rawIssues, rawReleases] = await Promise.all([
        githubJson(base),
        githubJson(`${base}/pulls?state=open&per_page=30`),
        githubJson(`${base}/issues?state=open&per_page=30`),
        githubJson(`${base}/releases?per_page=10`),
      ]);
      if (seq !== fetchSeq) return;

      state.repoInfo = info;
      state.pulls = (Array.isArray(rawPulls) ? rawPulls : []).map((pr) => ({
        number: pr.number,
        title: pr.title,
        author: pr.user?.login ?? "unknown",
        draft: Boolean(pr.draft),
        labels: (pr.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean),
        updatedAt: pr.updated_at,
        url: pr.html_url,
      }));
      state.issues = (Array.isArray(rawIssues) ? rawIssues : [])
        .filter((item) => !item.pull_request)
        .map((issue) => ({
          number: issue.number,
          title: issue.title,
          author: issue.user?.login ?? "unknown",
          labels: (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean),
          comments: Number(issue.comments ?? 0),
          updatedAt: issue.updated_at,
          url: issue.html_url,
        }));
      state.releases = (Array.isArray(rawReleases) ? rawReleases : []).map((rel) => ({
        tagName: rel.tag_name,
        name: rel.name || rel.tag_name,
        author: rel.author?.login ?? "unknown",
        prerelease: Boolean(rel.prerelease),
        publishedAt: rel.published_at || rel.created_at,
        url: rel.html_url,
      }));
      state.liveLoaded = true;
      state.liveMeta = { repo: parsed.fullName, lastSyncedAt: new Date().toISOString() };

      flToast({
        title: `Loaded ${parsed.fullName}`,
        description: `${state.pulls.length} open PRs, ${state.issues.length} issues, ${state.releases.length} releases.`,
        variant: "success",
      });
    } catch (err) {
      if (seq !== fetchSeq) return;
      const msg = err instanceof Error ? err.message : String(err);
      state.liveError = msg;
      flToast({ title: "GitHub fetch failed", description: msg, variant: "error" });
    } finally {
      if (seq === fetchSeq) {
        state.loading = false;
        render();
      }
    }
  }

  async function refreshConnectionStatus() {
    const status = await githubApi.status().catch(() => null);
    const isReady = Boolean(
      status &&
        !status.needsGrant &&
        (status.grantState === "ready" || status.connected === true || status.auth === "headers"),
    );
    state.connected = isReady;
    if (isReady) {
      await loadUserRepos();
      if (!state.activeRepo) {
        state.activeRepo = state.repos[0] ?? SAMPLE_REPOS[0];
        els.repoInput.value = state.activeRepo;
      }
    }
    render();
    return isReady;
  }

  async function connectGitHub() {
    try {
      await githubApi.requestAccess({
        reason: "Fetch live repository metadata, pull requests, issues, and releases.",
      });
      const ready = await refreshConnectionStatus();
      if (ready && state.activeRepo) {
        await fetchLiveRepo(state.activeRepo);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel/i.test(msg)) {
        flToast({ title: "Could not connect GitHub", description: msg, variant: "warning" });
      }
    }
  }

  // Subscribe to Day-1 seeded collections (displayed before GitHub is connected).
  db.collection("pulse_meta").live({ limit: 5 }).subscribe(({ records }) => {
    const latest = records.find((r) => r.id === "latest");
    if (latest) state.sample.meta = latest.data;
    if (!state.connected) render();
  });
  db.collection("pulse_pulls").live({ limit: 50 }).subscribe(({ records }) => {
    state.sample.pulls = records.map((r) => r.data).sort((a, b) => Number(b.number ?? 0) - Number(a.number ?? 0));
    if (!state.connected) render();
  });
  db.collection("pulse_issues").live({ limit: 50 }).subscribe(({ records }) => {
    state.sample.issues = records.map((r) => r.data).sort((a, b) => Number(b.number ?? 0) - Number(a.number ?? 0));
    if (!state.connected) render();
  });
  db.collection("pulse_releases").live({ limit: 25 }).subscribe(({ records }) => {
    state.sample.releases = records
      .map((r) => r.data)
      .sort((a, b) => String(b.publishedAt ?? "").localeCompare(String(a.publishedAt ?? "")));
    if (!state.connected) render();
  });

  els.repoSelect.addEventListener("change", (event) => {
    const selected = event.target.value || "";
    if (!selected) return;
    els.repoInput.value = selected;
    state.activeRepo = selected;
    if (state.connected) void fetchLiveRepo(selected);
  });
  els.repoForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (state.connected) void fetchLiveRepo(els.repoInput.value);
  });
  els.connectBtn.addEventListener("click", () => void connectGitHub());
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

  const ready = await refreshConnectionStatus();
  if (ready && state.activeRepo) {
    await fetchLiveRepo(state.activeRepo);
  }
}

boot().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  state.bootError = msg;
  if (els.statusBadge) {
    els.statusBadge.className = "fl-badge fl-badge-destructive";
    els.statusBadge.textContent = "Startup Error";
  }
  if (els.syncMeta) els.syncMeta.textContent = "Could not initialize GitHub Repo Pulse.";
  renderErrorBanner("Failed to initialize GitHub Repo Pulse", msg);
  flToast({ title: "Failed to initialize GitHub Repo Pulse", description: msg, variant: "error" });
});
