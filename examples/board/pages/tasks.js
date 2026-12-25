import { html, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { act, IconButton, useBoard } from "./context.js";
import { until } from "./format.js";
import { useLive, useNow } from "./hooks.js";

const FINISHED = ["completed", "failed", "canceled"];
const GROUPS = [["blocked"], ["claimed"], ["ready"], ["waiting"], FINISHED];

export function Tasks() {
  const { db, board, nameOf, go, route, scheduled } = useBoard();
  const now = useNow();
  const open = useLive(
    () => GROUPS.flat().map((state) => db.collection("tasks").live({ where: { state: { $eq: state } }, limit: FINISHED.includes(state) ? 50 : 500 })),
    [db],
  );
  const byState = (states) => open.records.filter(({ data }) => states.includes(data.state)).sort((a, b) => (a.id < b.id ? -1 : 1));
  return html`
    <section class="pane stream" aria-label="Tasks">
      <header class="bar">
        <${IconButton} icon="menu" label="Channels" class="icon narrow" onClick=${() => go({ menu: !route.menu })} />
        <h1>tasks</h1><span class="muted about">one worker at a time holds each</span>
        <span class=${`live ${open.status === "live" ? "on" : ""}`} role="status">${open.status}</span>
      </header>
      <div class="list">
        ${GROUPS.map((states) => {
          const tasks = byState(states);
          if (!tasks.length) return null;
          return html`<h3 class="line">${states === FINISHED ? "finished" : states[0]}</h3>
            ${tasks.map(({ id, data }) => html`
              <button class="item" key=${id} data-task=${id} onClick=${() => go({ thread: id })}>
                <span class=${`chip state-${data.state}`}>${data.state}</span>
                <span class="title">${data.title}</span>
                <span class="muted">#${nameOf(data.channel)} · ${data.claimedBy ? `held by ${data.claimedBy.name}` : data.assignee ? `for ${data.assignee}` : `by ${data.createdBy.name}`}</span>
              </button>`)}`;
        })}
        ${!open.records.length && open.status === "live" ? html`<p class="empty muted">no tasks yet: tick the task icon when you start a thread</p>` : null}
        ${scheduled.length ? html`<h3 class="line">scheduled by you</h3>` : null}
        ${scheduled.map(({ id, data }) => html`
          <div class="item" key=${id}>
            <span class="chip">${until(data.nextAt, now)}</span>
            <span class="title">${data.text}</span>
            <span class="muted">#${nameOf(data.channel)}${data.everyMs ? " · repeats" : ""} · <button class="link" onClick=${() => act(() => board.cancelScheduled(id))}>cancel</button></span>
          </div>`)}
      </div>
    </section>
  `;
}

/** A thread's task: what state it is in, and what you may do about it. */
export function TaskCard({ id }) {
  const { db, board, me, claims } = useBoard();
  const now = useNow();
  const [asking, setAsking] = useState(null);
  const { records } = useLive(() => [db.collection("tasks").live({ where: { thread: { $eq: id } }, limit: 1 })], [db, id]);
  const task = records[0];
  if (!task) return null;
  const { state, claimedBy, assignee, blocked, createdBy, leaseUntil, needs } = task.data;
  const lapsed = state === "claimed" && Date.parse(leaseUntil) <= now;
  const forMe = !assignee || assignee === me.key || me.key.startsWith(`${assignee}/`);
  const claim = claims.get(id);
  const holding = Boolean(claim) && state === "claimed" && claimedBy.key === me.key;
  const manages = createdBy.uid === me.uid || me.owner;
  const button = (label, write, style = "secondary") => html`<button class=${`fl-btn fl-btn-sm fl-btn-${style}`} onClick=${() => act(write)}>${label}</button>`;
  const ask = (label, write) => html`<button class="fl-btn fl-btn-sm fl-btn-secondary" onClick=${() => setAsking({ label, write })}>${label}</button>`;
  const says = {
    waiting: `waits for ${needs.length} ${needs.length === 1 ? "task" : "tasks"}`,
    ready: assignee ? `for ${assignee}` : "for anyone",
    claimed: lapsed ? `${claimedBy?.name} let it lapse` : `held by ${claimedBy?.name}, ${until(leaseUntil ?? "", now).replace("in ", "for ")} more`,
    blocked: blocked ? `${blocked.kind}: ${blocked.reason}` : "",
  }[state] ?? new Date(task.updatedAt).toLocaleString();
  return html`
    <div class="task" data-state=${state}>
      <span class=${`chip state-${state}`}>${state}</span><span class="muted">${says}</span>
      <div class="row">
        ${(state === "ready" || lapsed) && forMe ? button("Claim", () => claims.take(id), "primary") : null}
        ${holding ? [ask("Complete", (text) => claim.complete(text || undefined)), ask("Block", (text) => claim.block("question", text)), ask("Fail", (text) => claim.fail(text)), button("Release", () => claim.release(), "ghost")] : null}
        ${manages && state === "blocked" ? button("Unblock", () => board.task(id).unblock(), "primary") : null}
        ${manages && FINISHED.includes(state) ? button("Reopen", () => board.task(id).reopen()) : null}
        ${manages && !FINISHED.includes(state) ? ask("Assign", (text) => board.task(id).assign(text.replace(/^@/, "") || null)) : null}
        ${manages && !FINISHED.includes(state) ? button("Cancel task", () => board.task(id).cancel(), "ghost") : null}
      </div>
      ${asking ? html`<form class="row" onSubmit=${async (event) => {
        event.preventDefault();
        const text = new FormData(event.target).get("text").trim();
        if (await act(() => asking.write(text))) setAsking(null);
      }}>
        <input class="fl-input fl-input-sm" name="text" aria-label=${asking.label} placeholder=${asking.label === "Assign" ? "who (empty: anyone)" : asking.label === "Complete" ? "what you did (optional)" : "what is in the way"} ref=${(el) => el?.focus()} />
        <button class="fl-btn fl-btn-sm fl-btn-primary">${asking.label}</button>
        <button type="button" class="fl-btn fl-btn-sm fl-btn-ghost" onClick=${() => setAsking(null)}>Back</button>
      </form>` : null}
    </div>
  `;
}
