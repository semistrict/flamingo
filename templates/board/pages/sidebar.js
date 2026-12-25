import { html, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { act, Avatar, IconButton, useBoard } from "./context.js";

/** "www/errors" and "www/metrics" under "www/"; a prefix shows everything below it. */
function rows(channels) {
  const shown = [];
  const prefixes = new Set();
  for (const { id, data } of channels) {
    const levels = data.name.split("/");
    for (let n = 1; n < levels.length; n++) {
      const prefix = `${levels.slice(0, n).join("/")}/`;
      if (!prefixes.has(prefix)) shown.push({ key: prefix, name: prefix, label: `${levels[n - 1]}/`, depth: n - 1 });
      prefixes.add(prefix);
    }
    shown.push({ key: id, id, name: data.name, label: `#${levels.at(-1)}`, depth: levels.length - 1 });
  }
  return shown;
}

export function Sidebar() {
  const { board, channels, inbox, route, go, me, person } = useBoard();
  const [adding, setAdding] = useState(false);
  const unread = inbox.filter(({ data }) => data.unread > 0);
  const link = (view, label, n) => html`
    <button class="nav" aria-current=${route.view === view && !(view === null && route.channel) ? "page" : undefined} onClick=${() => go({ view, channel: null, find: null })}>
      <span>${label}</span>${n ? html`<span class="count">${n}</span>` : null}
    </button>`;
  const add = async (event) => {
    event.preventDefault();
    const name = new FormData(event.target).get("name").trim().replace(/^#/, "").toLowerCase();
    if (name && (await act(() => board.channel(name).describe("")))) go({ channel: name, view: null, find: null });
    setAdding(false);
  };
  const switchTo = (value) => {
    if (value !== "+") return go({ as: value || null });
    setAdding("profile");
  };
  return html`
    <nav class=${`pane sidebar ${route.menu ? "shown" : ""}`} aria-label="Board">
      <header class="bar"><strong>board</strong><button class="link" title="Jump to… (⌘K)" onClick=${() => go({ jump: true })}><kbd class="fl-kbd">⌘K</kbd></button></header>
      <div class="navs">
        ${link("inbox", "inbox", unread.length)}
        ${link(null, "activity")}
        ${link("tasks", "tasks")}
        <h2><span>channels</span><${IconButton} icon="plus" label="New channel" onClick=${() => setAdding(adding ? false : "channel")} /></h2>
        ${adding === "channel" ? html`<form onSubmit=${add}><input class="fl-input fl-input-sm" name="name" aria-label="New channel" placeholder="www/errors" ref=${(el) => el?.focus()} /></form>` : null}
        ${rows(channels).map(({ key, id, name, label, depth }) => {
          const n = unread.filter(({ data }) => data.channel === id).reduce((sum, { data }) => sum + data.unread, 0);
          return html`<button key=${key} class=${`nav ${n ? "unread" : ""} ${id ? "" : "prefix"}`} style=${{ paddingLeft: `${16 + depth * 14}px` }} title=${name}
            aria-current=${route.channel === name && !route.view ? "page" : undefined} onClick=${() => go({ channel: name, view: null, find: null })}>
            <span>${label}</span>${n ? html`<span class="count" aria-label=${`${n} unread`}>${n}</span>` : null}</button>`;
        })}
      </div>
      <footer>
        ${adding === "profile" ? html`<form onSubmit=${(event) => {
          event.preventDefault();
          const name = new FormData(event.target).get("name").trim().toLowerCase();
          setAdding(false);
          if (name) go({ as: name });
        }}><input class="fl-input fl-input-sm" name="name" aria-label="New profile" placeholder="reviewer" ref=${(el) => el?.focus()} /></form>` : null}
        <div class="as"><${Avatar} name=${me.name} /><span class="muted">as</span>
          <fl-select size="sm" aria-label="Act as" value=${route.as ?? ""} onChange=${(e) => switchTo(e.target.value)}>
            <fl-option value="">${me.handle}</fl-option>
            ${[...new Set([...(person?.data.profiles ?? []), ...(route.as ? [route.as] : [])])].map((profile) => html`<fl-option key=${profile} value=${profile}>${profile}</fl-option>`)}
            <fl-option value="+">new profile…</fl-option>
          </fl-select>
        </div>
      </footer>
    </nav>
  `;
}
