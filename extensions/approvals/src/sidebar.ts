import { connectExtensionHost } from "@flamingo/extension-sdk";
import type { LiveQueryServerFrame, RecordEnvelope } from "@flamingo/protocol";

interface SignerData {
  id?: string;
  name?: string;
  handle?: string;
  type?: string;
  isOwner?: boolean;
  agentName?: string;
}

function relativeTime(iso?: string): string {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 45) return "just now";
  const m = Math.floor(diffSec / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0]!}${parts[parts.length - 1]![0]!}`.toUpperCase();
}

function colorForId(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  const hue = Math.abs(hash) % 360;
  return `hsl(${hue}, 64%, 46%)`;
}

function routeDocId(route: string, uid: string): string {
  const safeRoute = route
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "root";
  const safeUid = uid.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 48);
  return `${safeRoute}__${safeUid}`;
}

async function main(): Promise<void> {
  const ext = await connectExtensionHost();
  const info = await ext.info();
  const db = ext.database();
  const ui = ext.ui();
  const page = ext.page();
  const cache = ext.cache();

  const NS = info.namespace;
  const CACHE_KEY = "approvals:v1";
  let activeRoute = (await page.route().catch(() => "/")) || "/";
  const recordsById = new Map<string, RecordEnvelope>();
  let busy = false;

  const summaryEl = document.getElementById("summary")!;
  const noteInput = document.getElementById("note") as HTMLTextAreaElement;
  const approveBtn = document.getElementById("btn-approve") as HTMLButtonElement;
  const changesBtn = document.getElementById("btn-changes") as HTMLButtonElement;
  const revokeBtn = document.getElementById("btn-revoke") as HTMLButtonElement;
  const closeBtn = document.getElementById("btn-close") as HTMLButtonElement;
  const listEl = document.getElementById("list")!;
  const toastEl = document.getElementById("toast")!;

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const showToast = (msg: string) => {
    toastEl.textContent = msg;
    toastEl.classList.add("open");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("open"), 3400);
  };

  const myRecordForRoute = (): RecordEnvelope | null => {
    const uid = info.viewer?.uid;
    if (!uid) return null;
    for (const rec of recordsById.values()) {
      const signer = rec.data.signer as SignerData | undefined;
      if ((rec.data.route || "/") === activeRoute && (signer?.id === uid || rec.ownerId === uid)) {
        return rec;
      }
    }
    return null;
  };

  function persistCache(): void {
    void cache.set(CACHE_KEY, JSON.stringify([...recordsById.values()])).catch(() => {});
  }

  function render(): void {
    const forRoute = [...recordsById.values()]
      .filter((r) => (r.data.route || "/") === activeRoute)
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

    const approvedCount = forRoute.filter((r) => r.data.status === "approved").length;
    const changesCount = forRoute.filter((r) => r.data.status === "changes_requested").length;
    void ui.setBadge(approvedCount);

    summaryEl.textContent =
      forRoute.length === 0
        ? `No sign-offs on ${activeRoute} yet`
        : `${approvedCount} approved · ${changesCount} changes requested`;

    const mine = myRecordForRoute();
    approveBtn.classList.toggle("active", mine?.data.status === "approved");
    changesBtn.classList.toggle("active", mine?.data.status === "changes_requested");
    revokeBtn.style.display = mine ? "inline-flex" : "none";
    approveBtn.disabled = busy;
    changesBtn.disabled = busy;
    revokeBtn.disabled = busy;

    listEl.replaceChildren();
    if (forRoute.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "Be the first org member to sign off on this page.";
      listEl.append(empty);
      return;
    }

    for (const rec of forRoute) {
      const signer = (rec.data.signer as SignerData | undefined) ?? {};
      const name = signer.agentName || signer.name || rec.ownerId || "Member";
      const isApproved = rec.data.status === "approved";

      const card = document.createElement("div");
      card.className = "card";

      const head = document.createElement("div");
      head.className = "card-head";

      const who = document.createElement("div");
      who.className = "who";
      const av = document.createElement("span");
      av.className = "avatar";
      av.style.background = colorForId(signer.id || rec.id);
      av.textContent = initialsFor(name);
      const nm = document.createElement("span");
      nm.className = "name";
      nm.textContent = name;
      who.append(av, nm);
      if (signer.agentName) {
        const pill = document.createElement("span");
        pill.className = "agent-pill";
        pill.textContent = "Agent";
        who.append(pill);
      }

      const status = document.createElement("span");
      status.className = `status ${isApproved ? "ok" : "warn"}`;
      status.textContent = isApproved ? "Approved" : "Changes";

      head.append(who, status);
      card.append(head);

      const note = typeof rec.data.note === "string" ? rec.data.note.trim() : "";
      if (note) {
        const body = document.createElement("div");
        body.className = "note";
        body.textContent = note;
        card.append(body);
      }

      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = relativeTime(rec.updatedAt || rec.createdAt);
      card.append(meta);
      listEl.append(card);
    }
  }

  async function submitDecision(status: "approved" | "changes_requested"): Promise<void> {
    if (busy || !info.viewer?.uid) return;
    busy = true;
    render();
    try {
      const existing = myRecordForRoute();
      const note = noteInput.value.trim();
      if (existing) {
        const updated = await db.update(existing.path, {
          status,
          note,
          signer: { $actor: "caller" },
        });
        recordsById.set(updated.id, updated);
      } else {
        const id = routeDocId(activeRoute, info.viewer.uid);
        const created = await db.create(
          NS,
          {
            route: activeRoute,
            status,
            note,
            signer: { $actor: "caller" },
          },
          { id },
        );
        recordsById.set(created.id, created);
      }
      noteInput.value = "";
      persistCache();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not save approval");
    } finally {
      busy = false;
      render();
    }
  }

  async function revokeDecision(): Promise<void> {
    const existing = myRecordForRoute();
    if (busy || !existing) return;
    busy = true;
    render();
    try {
      await db.delete(existing.path);
      recordsById.delete(existing.id);
      persistCache();
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not revoke approval");
    } finally {
      busy = false;
      render();
    }
  }

  approveBtn.addEventListener("click", () => void submitDecision("approved"));
  changesBtn.addEventListener("click", () => void submitDecision("changes_requested"));
  revokeBtn.addEventListener("click", () => void revokeDecision());
  closeBtn.addEventListener("click", () => void ui.closeSidebar());

  try {
    const raw = await cache.get(CACHE_KEY);
    if (raw) {
      const cached = JSON.parse(raw) as RecordEnvelope[];
      if (Array.isArray(cached)) {
        for (const rec of cached) recordsById.set(rec.id, rec);
        render();
      }
    }
  } catch {
    // Ignore corrupt cache
  }

  await Promise.all([
    page.onRouteChange((route) => {
      activeRoute = route;
      render();
    }),
    ext.subscribe(
      {
        op: "subscribe",
        subId: "ext-approvals",
        collection: NS,
        collectionGroup: false,
        recursive: false,
        limit: 100,
        includeInitial: true,
      },
      (frame: LiveQueryServerFrame) => {
        if (frame.op === "snapshot") {
          recordsById.clear();
          for (const rec of frame.records) recordsById.set(rec.id, rec);
          render();
          persistCache();
        } else if (frame.op === "event") {
          if (frame.event === "delete" || frame.event === "leave") {
            recordsById.delete(frame.record.id);
          } else {
            recordsById.set(frame.record.id, frame.record);
          }
          render();
          persistCache();
        }
      },
    ),
  ]);

  render();
}

void main();
