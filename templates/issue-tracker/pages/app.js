import {
  html,
  render,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "/npm/htm@3.1.1/preact/standalone/+esm";
import { createSiteClient, toFlamingoError } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";
import { useHotkeys, useLiveQuery } from "./hooks.js";

/* ----------------------------- Domain Metadata ----------------------------- */

const STATUSES = [
  { id: "in_progress", label: "In Progress", symbol: "◐", color: "var(--warning)" },
  { id: "in_review", label: "In Review", symbol: "◔", color: "var(--chart-4)" },
  { id: "todo", label: "Todo", symbol: "○", color: "var(--muted-foreground)" },
  { id: "backlog", label: "Backlog", symbol: "◌", color: "var(--muted-foreground)" },
  { id: "done", label: "Done", symbol: "●", color: "var(--success)" },
  { id: "canceled", label: "Canceled", symbol: "⊘", color: "var(--destructive)" },
];

const BOARD_STATUSES = ["backlog", "todo", "in_progress", "in_review", "done"];

const PRIORITIES = [
  { id: 1, label: "Urgent", symbol: "▲", color: "var(--destructive)" },
  { id: 2, label: "High", symbol: "▮▮▮", color: "var(--warning)" },
  { id: 3, label: "Medium", symbol: "▮▮", color: "var(--chart-3)" },
  { id: 4, label: "Low", symbol: "▮", color: "var(--muted-foreground)" },
  { id: 0, label: "No priority", symbol: "—", color: "var(--muted-foreground)" },
];

const STATUS_BY_ID = Object.fromEntries(STATUSES.map((s) => [s.id, s]));
const PRIORITY_BY_ID = Object.fromEntries(PRIORITIES.map((p) => [p.id, p]));

function initials(name) {
  if (!name) return "?";
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");
}

function relativeTime(iso) {
  if (!iso) return "";
  const secs = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

function nextStatusId(current) {
  const order = ["backlog", "todo", "in_progress", "in_review", "done"];
  const idx = order.indexOf(current);
  return order[(idx + 1) % order.length];
}

function nextPriorityId(current) {
  const order = [1, 2, 3, 4, 0];
  const idx = order.indexOf(current ?? 0);
  return order[(idx + 1) % order.length];
}

/** What a failed write says: TRACKER's own refusals and Flamingo's errors alike. */
function messageOf(err, fallback) {
  return toFlamingoError(err).message || fallback;
}

/* ----------------------------- Subcomponents ----------------------------- */

function StatusIcon({ statusId, onClick, title }) {
  const meta = STATUS_BY_ID[statusId] ?? STATUS_BY_ID.todo;
  if (!onClick) {
    return html`<span style=${{ color: meta.color, fontSize: "13px" }} title=${meta.label}>${meta.symbol}</span>`;
  }
  return html`
    <button
      type="button"
      class="status-btn"
      style=${{ color: meta.color }}
      title=${title ?? `${meta.label} (click to advance)`}
      onClick=${(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      ${meta.symbol}
    </button>
  `;
}

function PriorityIcon({ priority, onClick }) {
  const meta = PRIORITY_BY_ID[priority ?? 0] ?? PRIORITY_BY_ID[0];
  return html`
    <button
      type="button"
      class="prio-btn"
      style=${{ color: meta.color, fontSize: priority === 1 ? "11px" : "9px", letterSpacing: "-1px" }}
      title=${`${meta.label} (click to cycle)`}
      onClick=${(e) => {
        e.stopPropagation();
        onClick?.();
      }}
    >
      ${meta.symbol}
    </button>
  `;
}

function IssueDetailDrawer({
  db,
  tracker,
  issue,
  projects,
  cycles,
  labels,
  onPatch,
  onDelete,
  onClose,
  notify,
}) {
  const [title, setTitle] = useState(issue.data.title ?? "");
  const [description, setDescription] = useState(issue.data.description ?? "");
  const [commentText, setCommentText] = useState("");
  const [posting, setPosting] = useState(false);

  // Sync local inputs when switching issues or receiving remote edits
  useEffect(() => {
    setTitle(issue.data.title ?? "");
    setDescription(issue.data.description ?? "");
  }, [issue.id, issue.version]);

  // Dynamic nested live query for this issue's comments (multiplexed on the same WebSocket!)
  const comments = useLiveQuery(
    () =>
      db
        .collection(`issues/${issue.id}/comments`)
        .live({ orderBy: [{ field: "createdAt", dir: "asc" }], limit: 100 }),
    [db, issue.id],
  );

  const commitTitle = () => {
    const trimmed = title.trim();
    if (trimmed && trimmed !== issue.data.title) {
      onPatch(issue.id, { title: trimmed });
    }
  };

  const commitDescription = () => {
    if (description !== (issue.data.description ?? "")) {
      onPatch(issue.id, { description });
    }
  };

  const toggleLabel = (labelId) => {
    const current = Array.isArray(issue.data.labels) ? issue.data.labels : [];
    const next = current.includes(labelId)
      ? current.filter((l) => l !== labelId)
      : [...current, labelId];
    onPatch(issue.id, { labels: next });
  };

  const submitComment = async (e) => {
    e?.preventDefault();
    const body = commentText.trim();
    if (!body || posting) return;
    setPosting(true);
    try {
      // The binding signs the comment with who you are.
      await tracker().issue(issue.data.identifier).comment(body);
      setCommentText("");
    } catch (err) {
      notify(messageOf(err, "Failed to post comment"), true);
    } finally {
      setPosting(false);
    }
  };

  const activeLabels = Array.isArray(issue.data.labels) ? issue.data.labels : [];

  return html`
    <aside class="drawer" aria-label="Issue details">
      <div class="drawer-header">
        <span class="issue-id">${issue.data.identifier}</span>
        <div class="fl-row fl-row-sm fl-row-nowrap">
          <button
            type="button"
            class="fl-btn fl-btn-sm fl-btn-ghost fl-btn-destructive"
            title="Delete issue"
            onClick=${() => onDelete(issue)}
          >
            Delete
          </button>
          <button
            type="button"
            class="fl-btn fl-btn-sm fl-btn-ghost fl-btn-icon"
            title="Close (Esc)"
            onClick=${onClose}
          >
            ✕
          </button>
        </div>
      </div>

      <div class="drawer-body">
        <input
          class="drawer-title-input"
          value=${title}
          onInput=${(e) => setTitle(e.currentTarget.value)}
          onBlur=${commitTitle}
          onKeyDown=${(e) => {
            if (e.key === "Enter") {
              e.currentTarget.blur();
            }
          }}
        />

        <textarea
          class="fl-textarea"
          placeholder="Add a description…"
          value=${description}
          onInput=${(e) => setDescription(e.currentTarget.value)}
          onBlur=${commitDescription}
        />

        <div class="prop-grid">
          <span class="prop-label">Status</span>
          <select
            class="fl-select fl-select-sm prop-select"
            value=${issue.data.status ?? "todo"}
            onChange=${(e) => onPatch(issue.id, { status: e.currentTarget.value })}
          >
            ${STATUSES.map((s) => html`<option value=${s.id}>${s.symbol} ${s.label}</option>`)}
          </select>

          <span class="prop-label">Priority</span>
          <select
            class="fl-select fl-select-sm prop-select"
            value=${String(issue.data.priority ?? 0)}
            onChange=${(e) => onPatch(issue.id, { priority: Number(e.currentTarget.value) })}
          >
            ${PRIORITIES.map((p) => html`<option value=${String(p.id)}>${p.label}</option>`)}
          </select>

          <span class="prop-label">Assignee</span>
          <input
            class="fl-input fl-input-sm"
            placeholder="Unassigned"
            value=${issue.data.assignee ?? ""}
            onChange=${(e) => onPatch(issue.id, { assignee: e.currentTarget.value.trim() })}
          />

          <span class="prop-label">Project</span>
          <fl-select
            size="sm"
            aria-label="Project"
            value=${issue.data.projectId ?? ""}
            onChange=${(e) => onPatch(issue.id, { projectId: e.currentTarget.value })}
          >
            <fl-option value="">No project</fl-option>
            ${projects.map((p) => html`<fl-option value=${p.id}>${p.data.name}</fl-option>`)}
          </fl-select>

          <span class="prop-label">Cycle</span>
          <fl-select
            size="sm"
            aria-label="Cycle"
            value=${issue.data.cycleId ?? ""}
            onChange=${(e) => onPatch(issue.id, { cycleId: e.currentTarget.value })}
          >
            <fl-option value="">No cycle</fl-option>
            ${cycles.map((c) => html`<fl-option value=${c.id}>${c.data.name}</fl-option>`)}
          </fl-select>

          <span class="prop-label">Estimate</span>
          <fl-select
            size="sm"
            aria-label="Estimate"
            value=${String(issue.data.estimate ?? "")}
            onChange=${(e) =>
              onPatch(issue.id, {
                estimate: e.currentTarget.value ? Number(e.currentTarget.value) : null,
              })}
          >
            <fl-option value="">None</fl-option>
            ${[1, 2, 3, 5, 8].map((pt) => html`<fl-option value=${String(pt)}>${pt} pts</fl-option>`)}
          </fl-select>

          <span class="prop-label">Labels</span>
          <div class="label-picker">
            ${labels.map(
              (lbl) => html`
                <button
                  type="button"
                  class=${`label-toggle ${activeLabels.includes(lbl.id) ? "active" : ""}`}
                  onClick=${() => toggleLabel(lbl.id)}
                >
                  <span class="dot" style=${{ background: lbl.data.color }}></span>
                  ${lbl.data.name}
                </button>
              `,
            )}
          </div>
        </div>

        <div class="comments-section">
          <div style=${{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <strong style=${{ fontSize: "12.5px" }}>
              Activity &amp; Comments (${comments.records.length})
            </strong>
            <span style=${{ fontSize: "11px", color: "var(--muted-foreground)" }}>
              ${comments.status === "live" ? "live" : comments.status}
            </span>
          </div>

          ${comments.records.length === 0
            ? html`<div style=${{ fontSize: "12px", color: "var(--muted-foreground)" }}>
                No comments yet.
              </div>`
            : comments.records.map(
                (c) => html`
                  <div class="comment-card" key=${c.id}>
                    <div class="comment-head">
                      <strong>${c.data.author ?? "Anonymous"}</strong>
                      <span>${relativeTime(c.createdAt)}</span>
                    </div>
                    <div style=${{ whiteSpace: "pre-wrap" }}>${c.data.body}</div>
                  </div>
                `,
              )}

          <form class="comment-form" onSubmit=${submitComment}>
            <textarea
              class="fl-textarea"
              style=${{ minHeight: "64px" }}
              placeholder="Write a comment… (⌘/Ctrl+Enter to send)"
              value=${commentText}
              onInput=${(e) => setCommentText(e.currentTarget.value)}
              onKeyDown=${(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  submitComment(e);
                }
              }}
            />
            <div style=${{ display: "flex", justifyContent: "flex-end" }}>
              <button type="submit" class="fl-btn fl-btn-sm fl-btn-primary" disabled=${posting || !commentText.trim()}>
                ${posting ? "Posting…" : "Comment"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </aside>
  `;
}

function CreateIssueModal({
  teams,
  projects,
  cycles,
  labels,
  defaultTeamId,
  defaultStatus,
  viewerName,
  onCreate,
  onClose,
}) {
  const [teamId, setTeamId] = useState(defaultTeamId || teams[0]?.id || "eng");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState(defaultStatus || "todo");
  const [priority, setPriority] = useState(2);
  const [projectId, setProjectId] = useState("");
  const [cycleId, setCycleId] = useState("");
  const [assignee, setAssignee] = useState(viewerName ?? "");
  const [selectedLabels, setSelectedLabels] = useState([]);
  const [saving, setSaving] = useState(false);
  const titleRef = useRef(null);

  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const toggleLabel = (id) =>
    setSelectedLabels((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const submit = async (e) => {
    e.preventDefault();
    if (!title.trim() || saving) return;
    setSaving(true);
    try {
      await onCreate({
        teamId,
        title: title.trim(),
        description: description.trim(),
        status,
        priority: Number(priority),
        projectId,
        cycleId,
        assignee: assignee.trim(),
        labels: selectedLabels,
        estimate: null,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return html`
    <fl-dialog open flush hide-close style=${{ "--fl-dialog-width": "560px" }} onClose=${onClose}>
      <form class="modal" onSubmit=${submit}>
        <div class="modal-header">
          <span>New Issue</span>
          <button type="button" class="fl-btn fl-btn-sm fl-btn-ghost fl-btn-icon" onClick=${onClose}>✕</button>
        </div>
        <div class="modal-body">
          <input
            ref=${titleRef}
            class="fl-input"
            style=${{ fontSize: "15px", fontWeight: 600, height: "38px" }}
            placeholder="Issue title"
            required
            value=${title}
            onInput=${(e) => setTitle(e.currentTarget.value)}
          />
          <textarea
            class="fl-textarea"
            placeholder="Add description…"
            value=${description}
            onInput=${(e) => setDescription(e.currentTarget.value)}
          />
          <div class="fl-row fl-row-sm">
            <select
              class="fl-select fl-select-sm"
              style=${{ width: "auto" }}
              aria-label="Team"
              value=${teamId}
              onChange=${(e) => setTeamId(e.currentTarget.value)}
            >
              ${teams.map((t) => html`<option value=${t.id}>${t.data.icon} ${t.data.name}</option>`)}
            </select>
            <fl-select size="sm" aria-label="Status" value=${status} onChange=${(e) => setStatus(e.currentTarget.value)}>
              ${STATUSES.map((s) => html`<fl-option value=${s.id}>${s.symbol} ${s.label}</fl-option>`)}
            </fl-select>
            <fl-select
              size="sm"
              aria-label="Priority"
              value=${String(priority)}
              onChange=${(e) => setPriority(Number(e.currentTarget.value))}
            >
              ${PRIORITIES.map((p) => html`<fl-option value=${String(p.id)}>${p.label}</fl-option>`)}
            </fl-select>
            <fl-select
              size="sm"
              aria-label="Project"
              value=${projectId}
              onChange=${(e) => setProjectId(e.currentTarget.value)}
            >
              <fl-option value="">No project</fl-option>
              ${projects.map((p) => html`<fl-option value=${p.id}>${p.data.name}</fl-option>`)}
            </fl-select>
            <fl-select
              size="sm"
              aria-label="Cycle"
              value=${cycleId}
              onChange=${(e) => setCycleId(e.currentTarget.value)}
            >
              <fl-option value="">No cycle</fl-option>
              ${cycles.map((c) => html`<fl-option value=${c.id}>${c.data.name}</fl-option>`)}
            </fl-select>
            <input
              class="fl-input fl-input-sm"
              style=${{ width: "140px" }}
              placeholder="Assignee"
              value=${assignee}
              onInput=${(e) => setAssignee(e.currentTarget.value)}
            />
          </div>
          <div class="label-picker">
            ${labels.map(
              (lbl) => html`
                <button
                  type="button"
                  class=${`label-toggle ${selectedLabels.includes(lbl.id) ? "active" : ""}`}
                  onClick=${() => toggleLabel(lbl.id)}
                >
                  <span class="dot" style=${{ background: lbl.data.color }}></span>
                  ${lbl.data.name}
                </button>
              `,
            )}
          </div>
        </div>
        <div class="modal-footer">
          <span style=${{ fontSize: "11.5px", color: "var(--muted-foreground)" }}>
            Synced live to Flamingo
          </span>
          <div class="fl-row fl-row-sm fl-row-nowrap">
            <button type="button" class="fl-btn fl-btn-sm" onClick=${onClose}>Cancel</button>
            <button type="submit" class="fl-btn fl-btn-sm fl-btn-primary" disabled=${saving || !title.trim()}>
              ${saving ? "Creating…" : "Create Issue"}
            </button>
          </div>
        </div>
      </form>
    </fl-dialog>
  `;
}

function CommandPalette({ actions, onClose }) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions.slice(0, 14);
    return actions
      .filter((a) => `${a.label} ${a.keywords ?? ""}`.toLowerCase().includes(q))
      .slice(0, 14);
  }, [actions, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  const run = (item) => {
    if (!item) return;
    onClose();
    item.run();
  };

  return html`
    <fl-dialog open flush hide-close style=${{ "--fl-dialog-width": "560px" }} onClose=${onClose}>
      <div class="modal">
        <input
          ref=${inputRef}
          class="cmd-input"
          placeholder="Type a command or search issues…"
          value=${query}
          onInput=${(e) => setQuery(e.currentTarget.value)}
          onKeyDown=${(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActiveIdx((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActiveIdx((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              run(filtered[activeIdx]);
            }
          }}
        />
        <div class="cmd-list">
          ${filtered.length === 0
            ? html`<div class="fl-empty" style=${{ border: 0, padding: "24px" }}>No matching commands or issues.</div>`
            : filtered.map(
                (item, idx) => html`
                  <button
                    type="button"
                    key=${item.id}
                    class=${`cmd-item ${idx === activeIdx ? "active" : ""}`}
                    onMouseEnter=${() => setActiveIdx(idx)}
                    onClick=${() => run(item)}
                  >
                    <span>${item.icon ?? "→"}</span>
                    <span style=${{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      ${item.label}
                    </span>
                    ${item.hint ? html`<span class="hint">${item.hint}</span>` : null}
                  </button>
                `,
              )}
        </div>
      </div>
    </fl-dialog>
  `;
}

/* ----------------------------- Main Application ----------------------------- */

function IssueTrackerApp({ db, site, env }) {
  // Five live collections, all multiplexed over one WebSocket in the Flamingo shell,
  // with IndexedDB cache hydration.
  const teamsQ = useLiveQuery(() => db.collection("teams").live({ limit: 20 }), [db]);
  const projectsQ = useLiveQuery(() => db.collection("projects").live({ limit: 50 }), [db]);
  const cyclesQ = useLiveQuery(() => db.collection("cycles").live({ limit: 50 }), [db]);
  const labelsQ = useLiveQuery(() => db.collection("labels").live({ limit: 50 }), [db]);
  const issuesQ = useLiveQuery(
    () => db.collection("issues").live({ orderBy: [{ field: "number", dir: "desc" }], limit: 100 }),
    [db],
  );

  // Navigation & view state
  const [activeTeam, setActiveTeam] = useState("all");
  const [navFilter, setNavFilter] = useState({ kind: "view", id: "all" }); // view | project | cycle
  const [displayMode, setDisplayMode] = useState("list"); // list | board
  const [search, setSearch] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("all");
  const [labelFilter, setLabelFilter] = useState("all");
  const [sortBy, setSortBy] = useState("priority"); // priority | number | updated
  const [collapsed, setCollapsed] = useState({});

  // Selection, modals, and drag-and-drop state (writes go through TRACKER; the live queries show them)
  const [selectedId, setSelectedId] = useState(null);
  const [openIssueId, setOpenIssueId] = useState(null);
  const [createModal, setCreateModal] = useState(null); // null | { status }
  const [cmdOpen, setCmdOpen] = useState(false);
  const [draggedId, setDraggedId] = useState(null);
  const [dragOverStatus, setDragOverStatus] = useState(null);

  const searchRef = useRef(null);

  const notify = useCallback((message, isError = false) => {
    flToast({
      title: message,
      variant: isError ? "error" : "default",
      className: isError ? "toast error" : "toast",
      duration: 2800,
    });
  }, []);

  const allIssues = issuesQ.records;
  const viewerName = site.viewer.name ?? site.viewer.uid ?? "";

  const visibleIssues = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = allIssues.filter((rec) => {
      const d = rec.data;
      if (activeTeam !== "all" && d.teamId !== activeTeam) return false;
      if (navFilter.kind === "view") {
        if (navFilter.id === "active" && !["todo", "in_progress", "in_review"].includes(d.status)) return false;
        if (navFilter.id === "backlog" && d.status !== "backlog") return false;
        if (navFilter.id === "mine" && (!viewerName || (d.assignee ?? "").toLowerCase() !== viewerName.toLowerCase())) {
          return false;
        }
      } else if (navFilter.kind === "project" && d.projectId !== navFilter.id) {
        return false;
      } else if (navFilter.kind === "cycle" && d.cycleId !== navFilter.id) {
        return false;
      }
      if (priorityFilter !== "all" && String(d.priority ?? 0) !== priorityFilter) return false;
      if (labelFilter !== "all" && !(Array.isArray(d.labels) && d.labels.includes(labelFilter))) return false;
      if (q) {
        const hay = `${d.identifier ?? ""} ${d.title ?? ""} ${d.description ?? ""} ${d.assignee ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === "priority") {
        const pa = a.data.priority || 99;
        const pb = b.data.priority || 99;
        if (pa !== pb) return pa - pb;
      } else if (sortBy === "updated") {
        if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
      }
      return (b.data.number ?? 0) - (a.data.number ?? 0);
    });
  }, [allIssues, activeTeam, navFilter, priorityFilter, labelFilter, search, sortBy, viewerName]);

  const openIssue = useMemo(
    () => allIssues.find((i) => i.id === openIssueId) ?? null,
    [allIssues, openIssueId],
  );

  // Every write goes through the TRACKER binding, as agents' do: it decides who may close or delete
  // an issue and mints issue numbers. Calls on what it returns are pipelined (one round trip), and
  // the live queries above show the result as soon as it is written.
  const tracker = useCallback(() => {
    if (!env.TRACKER) throw new Error("You may not change this workspace (the TRACKER binding is not available to you).");
    return env.TRACKER;
  }, [env]);

  const patchIssue = useCallback(
    async (id, patch) => {
      const issue = issuesQ.byId.get(id);
      if (!issue) return;
      try {
        await tracker().issue(issue.data.identifier).edit(patch);
      } catch (err) {
        notify(messageOf(err, "Update failed"), true);
      }
    },
    [tracker, issuesQ.byId, notify],
  );

  const createIssue = useCallback(
    async ({ teamId, title, ...fields }) => {
      const team = teamsQ.byId.get(teamId);
      try {
        if (!team) throw new Error("Choose a team for the issue.");
        // The binding mints the number ("ENG-110"): the page never picks one.
        const created = tracker().team(team.data.key).file(title, fields);
        const [id, identifier] = await Promise.all([created.id, created.identifier]);
        setSelectedId(id);
        setOpenIssueId(id);
        notify(`Created ${identifier}`);
      } catch (err) {
        notify(messageOf(err, "Failed to create issue"), true);
        throw err;
      }
    },
    [tracker, teamsQ.byId, notify],
  );

  const deleteIssue = useCallback(
    async (issue) => {
      try {
        // Its comments go with it.
        await tracker().issue(issue.data.identifier).delete();
        if (openIssueId === issue.id) setOpenIssueId(null);
        if (selectedId === issue.id) setSelectedId(null);
        notify(`Deleted ${issue.data.identifier}`);
      } catch (err) {
        notify(messageOf(err, "Delete failed"), true);
      }
    },
    [tracker, openIssueId, selectedId, notify],
  );

  // Keyboard shortcuts
  useHotkeys(
    (e, { inInput }) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
        return;
      }
      if (e.key === "Escape") {
        if (cmdOpen) setCmdOpen(false);
        else if (createModal) setCreateModal(null);
        else if (openIssueId) setOpenIssueId(null);
        return;
      }
      if (inInput || cmdOpen || createModal) return;

      const key = e.key.toLowerCase();
      if (key === "c") {
        e.preventDefault();
        setCreateModal({ status: "todo" });
      } else if (key === "/") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (key === "b") {
        e.preventDefault();
        setDisplayMode((m) => (m === "list" ? "board" : "list"));
      } else if (key === "j" || key === "arrowdown") {
        e.preventDefault();
        if (visibleIssues.length === 0) return;
        const idx = visibleIssues.findIndex((i) => i.id === selectedId);
        const next = visibleIssues[Math.min(idx + 1, visibleIssues.length - 1)];
        if (next) setSelectedId(next.id);
      } else if (key === "k" || key === "arrowup") {
        e.preventDefault();
        if (visibleIssues.length === 0) return;
        const idx = visibleIssues.findIndex((i) => i.id === selectedId);
        const prev = visibleIssues[Math.max(idx - 1, 0)];
        if (prev) setSelectedId(prev.id);
      } else if (key === "enter" && selectedId) {
        e.preventDefault();
        setOpenIssueId(selectedId);
      } else if (key === "s" && selectedId) {
        const cur = visibleIssues.find((i) => i.id === selectedId);
        if (cur) {
          e.preventDefault();
          patchIssue(cur.id, { status: nextStatusId(cur.data.status) });
        }
      } else if (key === "p" && selectedId) {
        const cur = visibleIssues.find((i) => i.id === selectedId);
        if (cur) {
          e.preventDefault();
          patchIssue(cur.id, { priority: nextPriorityId(cur.data.priority) });
        }
      }
    },
    [cmdOpen, createModal, openIssueId, visibleIssues, selectedId, patchIssue],
  );

  // Command palette actions
  const paletteActions = useMemo(() => {
    const cmds = [
      { id: "new", icon: "+", label: "Create new issue", hint: "C", run: () => setCreateModal({ status: "todo" }) },
      {
        id: "toggle-view",
        icon: "⊞",
        label: `Switch to ${displayMode === "list" ? "Board" : "List"} view`,
        hint: "B",
        run: () => setDisplayMode((m) => (m === "list" ? "board" : "list")),
      },
      { id: "v-all", icon: "☰", label: "Go to All Issues", run: () => setNavFilter({ kind: "view", id: "all" }) },
      { id: "v-active", icon: "◐", label: "Go to Active Issues", run: () => setNavFilter({ kind: "view", id: "active" }) },
      { id: "v-backlog", icon: "◌", label: "Go to Backlog", run: () => setNavFilter({ kind: "view", id: "backlog" }) },
      ...projectsQ.records.map((p) => ({
        id: `prj-${p.id}`,
        icon: "◆",
        label: `Project: ${p.data.name}`,
        run: () => setNavFilter({ kind: "project", id: p.id }),
      })),
      ...allIssues.map((i) => ({
        id: `iss-${i.id}`,
        icon: STATUS_BY_ID[i.data.status]?.symbol ?? "○",
        label: `${i.data.identifier} ${i.data.title}`,
        keywords: `${i.data.assignee ?? ""} ${i.data.status ?? ""}`,
        hint: i.data.assignee || "Unassigned",
        run: () => {
          setSelectedId(i.id);
          setOpenIssueId(i.id);
        },
      })),
    ];
    return cmds;
  }, [displayMode, projectsQ.records, allIssues]);

  // Overall sync status across queries
  const syncStatus = useMemo(() => {
    const list = [teamsQ.status, projectsQ.status, cyclesQ.status, labelsQ.status, issuesQ.status];
    if (list.includes("error")) return "error";
    if (list.includes("reconnecting")) return "reconnecting";
    if (list.every((s) => s === "live")) return "live";
    return "connecting";
  }, [teamsQ.status, projectsQ.status, cyclesQ.status, labelsQ.status, issuesQ.status]);

  const viewTitle = useMemo(() => {
    if (navFilter.kind === "project") return projectsQ.byId.get(navFilter.id)?.data.name ?? "Project";
    if (navFilter.kind === "cycle") return cyclesQ.byId.get(navFilter.id)?.data.name ?? "Cycle";
    if (navFilter.id === "active") return "Active Issues";
    if (navFilter.id === "backlog") return "Backlog";
    if (navFilter.id === "mine") return "My Issues";
    return "All Issues";
  }, [navFilter, projectsQ.byId, cyclesQ.byId]);

  const groupedByStatus = useMemo(() => {
    const map = new Map();
    for (const s of STATUSES) map.set(s.id, []);
    for (const issue of visibleIssues) {
      const key = map.has(issue.data.status) ? issue.data.status : "todo";
      map.get(key).push(issue);
    }
    return map;
  }, [visibleIssues]);

  return html`
    <div class="shell">
      <aside class="sidebar">
        <div class="workspace-row">
          <div class="workspace-brand">
            <span class="brand-mark">F</span>
            <span>${site.info.databaseName || "Workspace"}</span>
          </div>
          <button
            type="button"
            class="fl-btn fl-btn-sm fl-btn-icon"
            title="New issue (C)"
            onClick=${() => setCreateModal({ status: "todo" })}
          >
            +
          </button>
        </div>

        <div class="nav-group">
          <div class="nav-heading">Views</div>
          ${[
            { id: "all", label: "All Issues", icon: "☰", count: allIssues.length },
            {
              id: "active",
              label: "Active",
              icon: "◐",
              count: allIssues.filter((i) => ["todo", "in_progress", "in_review"].includes(i.data.status)).length,
            },
            {
              id: "backlog",
              label: "Backlog",
              icon: "◌",
              count: allIssues.filter((i) => i.data.status === "backlog").length,
            },
            {
              id: "mine",
              label: "My Issues",
              icon: "◎",
              count: viewerName
                ? allIssues.filter((i) => (i.data.assignee ?? "").toLowerCase() === viewerName.toLowerCase()).length
                : 0,
            },
          ].map(
            (v) => html`
              <button
                type="button"
                key=${v.id}
                class=${`nav-item ${navFilter.kind === "view" && navFilter.id === v.id ? "active" : ""}`}
                onClick=${() => setNavFilter({ kind: "view", id: v.id })}
              >
                <span>${v.icon}</span>
                <span>${v.label}</span>
                <span class="count">${v.count}</span>
              </button>
            `,
          )}
        </div>

        <div class="nav-group">
          <div class="nav-heading">Teams</div>
          <button
            type="button"
            class=${`nav-item ${activeTeam === "all" ? "active" : ""}`}
            onClick=${() => setActiveTeam("all")}
          >
            <span>◈</span>
            <span>All Teams</span>
          </button>
          ${teamsQ.records.map(
            (t) => html`
              <button
                type="button"
                key=${t.id}
                class=${`nav-item ${activeTeam === t.id ? "active" : ""}`}
                onClick=${() => setActiveTeam(t.id)}
              >
                <span>${t.data.icon ?? "•"}</span>
                <span>${t.data.name}</span>
                <span class="count">${t.data.key}</span>
              </button>
            `,
          )}
        </div>

        <div class="nav-group">
          <div class="nav-heading">Cycles</div>
          ${cyclesQ.records.map((c) => {
            const cycIssues = allIssues.filter((i) => i.data.cycleId === c.id);
            const done = cycIssues.filter((i) => i.data.status === "done").length;
            const pct = cycIssues.length ? Math.round((done / cycIssues.length) * 100) : 0;
            return html`
              <div key=${c.id}>
                <button
                  type="button"
                  class=${`nav-item ${navFilter.kind === "cycle" && navFilter.id === c.id ? "active" : ""}`}
                  onClick=${() => setNavFilter({ kind: "cycle", id: c.id })}
                >
                  <span>⟳</span>
                  <span>${c.data.name}</span>
                  <span class="count">${pct}%</span>
                </button>
                <div class="cycle-bar"><span style=${{ width: `${pct}%` }}></span></div>
              </div>
            `;
          })}
        </div>

        <div class="nav-group">
          <div class="nav-heading">Projects</div>
          ${projectsQ.records.map(
            (p) => html`
              <button
                type="button"
                key=${p.id}
                class=${`nav-item ${navFilter.kind === "project" && navFilter.id === p.id ? "active" : ""}`}
                onClick=${() => setNavFilter({ kind: "project", id: p.id })}
              >
                <span class="dot" style=${{ background: p.data.color ?? "var(--primary)" }}></span>
                <span style=${{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  ${p.data.name}
                </span>
                <span class="count">${allIssues.filter((i) => i.data.projectId === p.id).length}</span>
              </button>
            `,
          )}
        </div>

        <div class="sidebar-footer">
          <span class="sync-status" data-status=${syncStatus}>
            <span class="sync-dot"></span>
            <span>
              ${issuesQ.hasPending
                ? "Saving…"
                : issuesQ.fromCache
                  ? "Syncing…"
                  : syncStatus === "live"
                    ? "Live"
                    : syncStatus}
            </span>
          </span>
          <button type="button" class="fl-btn fl-btn-sm fl-btn-ghost" onClick=${() => setCmdOpen(true)} title="Command Palette">
            <span class="fl-kbd">⌘K</span>
          </button>
        </div>
      </aside>

      <main class="main">
        <header class="topbar">
          <div class="topbar-title">
            <span>${viewTitle}</span>
            <span class="fl-badge">${visibleIssues.length}</span>
          </div>

          <div class="search-box">
            <input
              ref=${searchRef}
              placeholder="Search issues…"
              value=${search}
              onInput=${(e) => setSearch(e.currentTarget.value)}
            />
            <span class="fl-kbd">/</span>
          </div>

          <fl-select
            size="sm"
            aria-label="Filter by priority"
            value=${priorityFilter}
            onChange=${(e) => setPriorityFilter(e.currentTarget.value)}
          >
            <fl-option value="all">All priorities</fl-option>
            ${PRIORITIES.map((p) => html`<fl-option value=${String(p.id)}>${p.label}</fl-option>`)}
          </fl-select>

          <fl-select
            size="sm"
            aria-label="Filter by label"
            value=${labelFilter}
            onChange=${(e) => setLabelFilter(e.currentTarget.value)}
          >
            <fl-option value="all">All labels</fl-option>
            ${labelsQ.records.map((l) => html`<fl-option value=${l.id}>${l.data.name}</fl-option>`)}
          </fl-select>

          <fl-select
            size="sm"
            aria-label="Sort issues"
            value=${sortBy}
            onChange=${(e) => setSortBy(e.currentTarget.value)}
          >
            <fl-option value="priority">Sort: Priority</fl-option>
            <fl-option value="number">Sort: Newest</fl-option>
            <fl-option value="updated">Sort: Updated</fl-option>
          </fl-select>

          <div class="topbar-right">
            <fl-tabs
              aria-label="Display mode"
              value=${displayMode}
              onChange=${(e) => setDisplayMode(e.currentTarget.value)}
            >
              <fl-tab value="list">List</fl-tab>
              <fl-tab value="board">Board</fl-tab>
            </fl-tabs>
            <button
              type="button"
              class="fl-btn fl-btn-sm fl-btn-primary"
              onClick=${() => setCreateModal({ status: "todo" })}
            >
              + New Issue
            </button>
          </div>
        </header>

        <div class="content-wrap">
          <div class="content-scroll">
            ${issuesQ.status === "error"
              ? html`
                  <div class="fl-empty" style=${{ margin: "24px" }}>
                    <p style=${{ margin: 0 }}>${issuesQ.error?.message ?? "Failed to load issues."}</p>
                    <button type="button" class="fl-btn fl-btn-sm" onClick=${issuesQ.resync}>Retry</button>
                  </div>
                `
              : displayMode === "list"
                ? html`
                    <div>
                      ${STATUSES.map((status) => {
                        const rows = groupedByStatus.get(status.id) ?? [];
                        if (rows.length === 0 && (status.id === "canceled" || search)) return null;
                        const isCollapsed = Boolean(collapsed[status.id]);
                        return html`
                          <section class="status-group" key=${status.id}>
                            <div
                              class="status-group-header"
                              onClick=${() =>
                                setCollapsed((prev) => ({ ...prev, [status.id]: !prev[status.id] }))}
                            >
                              <${StatusIcon} statusId=${status.id} />
                              <span>${status.label}</span>
                              <span class="fl-badge">${rows.length}</span>
                              <button
                                type="button"
                                class="fl-btn fl-btn-sm fl-btn-ghost fl-btn-icon add-inline"
                                title=${`Add to ${status.label}`}
                                onClick=${(e) => {
                                  e.stopPropagation();
                                  setCreateModal({ status: status.id });
                                }}
                              >
                                +
                              </button>
                            </div>
                            ${!isCollapsed &&
                            rows.map((issue) => {
                              const project = projectsQ.byId.get(issue.data.projectId);
                              const issueLabels = (issue.data.labels ?? [])
                                .map((id) => labelsQ.byId.get(id))
                                .filter(Boolean);
                              return html`
                                <div
                                  key=${issue.id}
                                  class=${`issue-row ${selectedId === issue.id ? "selected" : ""}`}
                                  onClick=${() => {
                                    setSelectedId(issue.id);
                                    setOpenIssueId(issue.id);
                                  }}
                                >
                                  <${PriorityIcon}
                                    priority=${issue.data.priority}
                                    onClick=${() =>
                                      patchIssue(issue.id, { priority: nextPriorityId(issue.data.priority) })}
                                  />
                                  <span class="issue-id">${issue.data.identifier}</span>
                                  <${StatusIcon}
                                    statusId=${issue.data.status}
                                    onClick=${() =>
                                      patchIssue(issue.id, { status: nextStatusId(issue.data.status) })}
                                  />
                                  <span class="issue-title">${issue.data.title}</span>
                                  <div class="issue-meta">
                                    ${issueLabels.map(
                                      (l) => html`
                                        <span class="fl-badge" key=${l.id}>
                                          <span class="dot" style=${{ background: l.data.color }}></span>
                                          ${l.data.name}
                                        </span>
                                      `,
                                    )}
                                    ${project
                                      ? html`
                                          <span class="fl-badge">
                                            <span class="dot" style=${{ background: project.data.color }}></span>
                                            ${project.data.name}
                                          </span>
                                        `
                                      : null}
                                    ${issue.data.estimate
                                      ? html`<span class="fl-badge">${issue.data.estimate}</span>`
                                      : null}
                                    <span class="avatar" title=${issue.data.assignee || "Unassigned"}>
                                      ${initials(issue.data.assignee)}
                                    </span>
                                  </div>
                                </div>
                              `;
                            })}
                          </section>
                        `;
                      })}
                      ${visibleIssues.length === 0 && issuesQ.status === "live"
                        ? html`<div class="fl-empty" style=${{ margin: "24px" }}>No issues match the current filters. Press <span class="fl-kbd">C</span> to create one.</div>`
                        : null}
                    </div>
                  `
                : html`
                    <div class="board">
                      ${BOARD_STATUSES.map((statusId) => {
                        const status = STATUS_BY_ID[statusId];
                        const cards = groupedByStatus.get(statusId) ?? [];
                        return html`
                          <section
                            key=${statusId}
                            class=${`fl-card board-col ${dragOverStatus === statusId ? "drag-over" : ""}`}
                            onDragOver=${(e) => {
                              e.preventDefault();
                              if (dragOverStatus !== statusId) setDragOverStatus(statusId);
                            }}
                            onDragLeave=${() => {
                              if (dragOverStatus === statusId) setDragOverStatus(null);
                            }}
                            onDrop=${(e) => {
                              e.preventDefault();
                              setDragOverStatus(null);
                              const droppedId = draggedId || e.dataTransfer?.getData("text/plain");
                              setDraggedId(null);
                              if (!droppedId) return;
                              const existing = allIssues.find((i) => i.id === droppedId);
                              if (existing && existing.data.status !== statusId) {
                                patchIssue(droppedId, { status: statusId });
                              }
                            }}
                          >
                            <div class="fl-card-header" style=${{ padding: "10px 14px" }}>
                              <div class="fl-row fl-row-sm fl-row-nowrap">
                                <${StatusIcon} statusId=${statusId} />
                                <span style=${{ fontSize: "12.5px", fontWeight: 600 }}>${status.label}</span>
                                <span class="fl-badge">${cards.length}</span>
                              </div>
                              <button
                                type="button"
                                class="fl-btn fl-btn-sm fl-btn-ghost fl-btn-icon"
                                onClick=${() => setCreateModal({ status: statusId })}
                              >
                                +
                              </button>
                            </div>
                            <div class="board-col-body">
                              ${cards.map((issue) => {
                                const issueLabels = (issue.data.labels ?? [])
                                  .map((id) => labelsQ.byId.get(id))
                                  .filter(Boolean);
                                return html`
                                  <article
                                    key=${issue.id}
                                    draggable=${true}
                                    class=${`board-card ${selectedId === issue.id ? "selected" : ""} ${draggedId === issue.id ? "dragging" : ""}`}
                                    onDragStart=${(e) => {
                                      setDraggedId(issue.id);
                                      e.dataTransfer?.setData("text/plain", issue.id);
                                    }}
                                    onDragEnd=${() => {
                                      setDraggedId(null);
                                      setDragOverStatus(null);
                                    }}
                                    onClick=${() => {
                                      setSelectedId(issue.id);
                                      setOpenIssueId(issue.id);
                                    }}
                                  >
                                    <div class="board-card-top">
                                      <span class="issue-id">${issue.data.identifier}</span>
                                      <span class="avatar" title=${issue.data.assignee || "Unassigned"}>
                                        ${initials(issue.data.assignee)}
                                      </span>
                                    </div>
                                    <div class="board-card-title">${issue.data.title}</div>
                                    <div class="board-card-footer">
                                      <${PriorityIcon}
                                        priority=${issue.data.priority}
                                        onClick=${() =>
                                          patchIssue(issue.id, { priority: nextPriorityId(issue.data.priority) })}
                                      />
                                      ${issueLabels.map(
                                        (l) => html`
                                          <span class="fl-badge" key=${l.id}>
                                            <span class="dot" style=${{ background: l.data.color }}></span>
                                            ${l.data.name}
                                          </span>
                                        `,
                                      )}
                                    </div>
                                  </article>
                                `;
                              })}
                            </div>
                          </section>
                        `;
                      })}
                    </div>
                  `}
          </div>

          ${openIssue
            ? html`
                <${IssueDetailDrawer}
                  db=${db}
                  tracker=${tracker}
                  issue=${openIssue}
                  projects=${projectsQ.records}
                  cycles=${cyclesQ.records}
                  labels=${labelsQ.records}
                  onPatch=${patchIssue}
                  onDelete=${deleteIssue}
                  onClose=${() => setOpenIssueId(null)}
                  notify=${notify}
                />
              `
            : null}
        </div>
      </main>

      ${createModal
        ? html`
            <${CreateIssueModal}
              teams=${teamsQ.records}
              projects=${projectsQ.records}
              cycles=${cyclesQ.records}
              labels=${labelsQ.records}
              defaultTeamId=${activeTeam === "all" ? teamsQ.records[0]?.id : activeTeam}
              defaultStatus=${createModal.status}
              viewerName=${viewerName}
              onCreate=${createIssue}
              onClose=${() => setCreateModal(null)}
            />
          `
        : null}

      ${cmdOpen ? html`<${CommandPalette} actions=${paletteActions} onClose=${() => setCmdOpen(false)} />` : null}
    </div>
  `;
}

/* ----------------------------- Bootstrap ----------------------------- */

const rootEl = document.getElementById("app");
render(html`<div class="fl-empty" style=${{ margin: "24px" }}>Connecting to Flamingo…</div>`, rootEl);

try {
  const { db, site } = await createSiteClient();
  // CALLER, DB and the TRACKER binding, as this viewer: the page writes through TRACKER.
  const env = await db.env();
  render(html`<${IssueTrackerApp} db=${db} site=${site} env=${env} />`, rootEl);
} catch (err) {
  render(
    html`<div class="fl-empty" style=${{ margin: "24px" }}>Could not connect to database: ${err?.message ?? String(err)}</div>`,
    rootEl,
  );
}
