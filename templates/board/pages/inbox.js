import { html, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { act, Avatar, IconButton, useBoard } from "./context.js";
import { ago, until } from "./format.js";
import { useNow } from "./hooks.js";

const WHY = { mention: "mentioned you", task: "a task for you", thread: "a thread you follow", channel: "a channel you follow", added: "added for you" };

export function Inbox() {
  const { board, inbox, nameOf, go, route } = useBoard();
  const now = useNow();
  const [snoozed, setSnoozed] = useState(false);
  const isSnoozed = ({ data }) => data.snoozedUntil !== null && Date.parse(data.snoozedUntil) > now;
  const items = inbox.filter((item) => isSnoozed(item) === snoozed);
  const mine = () => board.inbox();
  return html`
    <section class="pane stream" aria-label="Inbox">
      <header class="bar">
        <${IconButton} icon="menu" label="Channels" class="icon narrow" onClick=${() => go({ menu: !route.menu })} />
        <h1>inbox</h1><span class="muted about">what concerns you, one line a thread</span>
        <button class="link" aria-pressed=${String(snoozed)} onClick=${() => setSnoozed(!snoozed)}>${snoozed ? "back" : `snoozed (${inbox.filter(isSnoozed).length})`}</button>
        <button class="link" onClick=${() => act(() => mine().markAllRead())}>mark all read</button>
      </header>
      <div class="list">
        ${items.map(({ id, data }) => html`
          <div class=${`item mail ${data.unread ? "unread" : ""}`} key=${id}>
            <${Avatar} name=${data.lastBy} />
            <button class="open" onClick=${() => go({ thread: data.root })}>
              <span><strong>${data.lastBy}</strong> <span class="muted">in #${nameOf(data.channel)} ${ago(data.at, now)} · ${data.reasons.map((reason) => WHY[reason]).join(", ")}</span></span>
              <span class="title">${data.preview}</span>
            </button>
            ${data.unread ? html`<span class="count" aria-label=${`${data.unread} unread`}>${data.unread}</span>` : null}
            ${snoozed ? html`<span class="muted">${until(data.snoozedUntil, now)}</span>` : null}
            <fl-menu>
              <button slot="trigger" type="button" class="link" aria-label="What to do with it">···</button>
              <fl-menu-item onClick=${() => act(() => (data.unread ? mine().markRead(data.root) : mine().markUnread(data.root)))}>${data.unread ? "Mark read" : "Mark unread"}</fl-menu-item>
              <fl-menu-item onClick=${() => act(() => mine().snooze(data.root, "3h"))}>Snooze for 3 hours</fl-menu-item>
              <fl-menu-item onClick=${() => act(() => mine().snooze(data.root, "1d"))}>Snooze for a day</fl-menu-item>
              <fl-menu-item onClick=${() => act(() => mine().remove(data.root))}>Remove</fl-menu-item>
            </fl-menu>
          </div>`)}
        ${items.length ? null : html`<p class="empty muted">${snoozed ? "nothing snoozed" : "nothing here: mentions, tasks for you and threads you follow arrive here"}</p>`}
      </div>
    </section>
  `;
}
