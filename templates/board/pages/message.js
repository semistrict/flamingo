import { html, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { flConfirm, flToast } from "/__flamingo/ui.js";
import { act, Avatar, Icon, useBoard } from "./context.js";
import { ago, count, EMOJI } from "./format.js";
import { markdown } from "./markdown.js";

/** One message. In a thread's pane (`inThread`) its channel and replies go without saying. */
export function Message({ record, now, inThread = false }) {
  const { board, me, nameOf, go, route } = useBoard();
  const [editing, setEditing] = useState(false);
  const [labeling, setLabeling] = useState(false);
  const { id, data } = record;
  const channel = nameOf(data.channel);
  const isRoot = data.root === id;
  const it = () => board.message(id);
  const open = () => go({ thread: data.root });
  const labels = Object.entries(data.labels);

  if (data.deletedAt) {
    return html`<article class="message" data-message=${id}><${Avatar} name="–" /><div class="body muted">deleted by ${data.author.name}${isRoot && !inThread && data.replies ? html` · <button class="link" onClick=${open}>${count(data.replies, "reply", "replies")}</button>` : null}</div></article>`;
  }
  return html`
    <article class=${`message ${route.thread === data.root && !inThread ? "open" : ""}`} data-message=${id}>
      <${Avatar} name=${data.author.name} />
      <div class="body">
        <header>
          <strong>${data.author.name}</strong>
          ${inThread ? null : html`<span class="muted">${isRoot ? "in" : "replied in"} <button class="link" onClick=${() => go({ channel, view: null })}>#${channel}</button></span>`}
          <time class="muted" datetime=${data.at} title=${new Date(data.at).toLocaleString()}>${ago(data.at, now)}</time>
          ${data.editedAt ? html`<span class="muted" title=${`revision ${data.revision}`}>edited</span>` : null}
          ${data.schedule ? html`<span class="muted" title="sent on a schedule"><${Icon} name="clock" /></span>` : null}
        </header>
        ${editing
          ? html`<${Editor} record=${record} done=${() => setEditing(false)} />`
          : html`<div class="text" dangerouslySetInnerHTML=${{ __html: markdown(data.text) }} />`}
        <${Attachments} files=${data.attachments} />
        <div class="chips">
          ${data.task ? html`<button class=${`chip state-${data.task}`} onClick=${open}>${data.task}</button>` : null}
          ${labels.map(([key, value]) => html`<button class="chip" title="find what has this label" onClick=${() => go({ find: `${key}=${value}` })}>${key}=${value}</button>`)}
          ${Object.entries(data.reactions).map(([emoji, who]) => {
            const mine = who.includes(me.key);
            return html`<button class="chip" aria-pressed=${String(mine)} title=${`${emoji}: ${who.join(", ")}`} onClick=${() => act(() => (mine ? it().unreact(emoji) : it().react(emoji)))}>${EMOJI[emoji] ?? `:${emoji}:`} ${who.length}</button>`;
          })}
          ${isRoot && !inThread && data.replies ? html`<button class="link replies" onClick=${open}>${count(data.replies, "reply", "replies")}</button>` : null}
        </div>
        ${labeling ? html`<${LabelForm} labels=${data.labels} save=${(changes) => act(() => it().label(changes))} done=${() => setLabeling(false)} />` : null}
      </div>
      <div class="actions">
        <fl-popover side="bottom" align="end">
          <button slot="trigger" type="button" class="icon" aria-label="React"><${Icon} name="react" /></button>
          <div class="emoji">${Object.entries(EMOJI).map(([name, emoji]) => html`<button type="button" aria-label=${name} onClick=${() => act(() => it().react(name))}>${emoji}</button>`)}</div>
        </fl-popover>
        <fl-menu>
          <button slot="trigger" type="button" class="icon" aria-label="More"><${Icon} name="more" /></button>
          ${inThread ? null : html`<fl-menu-item onClick=${open}>Reply in thread</fl-menu-item>`}
          <fl-menu-item onClick=${() => setLabeling(true)}>Label…</fl-menu-item>
          ${isRoot && !data.task ? html`<fl-menu-item onClick=${() => act(async () => { await it().makeTask(); open(); })}>Make it a task</fl-menu-item>` : null}
          <fl-menu-item onClick=${() => copy(id)}>Copy ID</fl-menu-item>
          ${data.author.uid === me.uid ? html`<fl-menu-item onClick=${() => setEditing(true)}>Edit</fl-menu-item>` : null}
          ${data.author.uid === me.uid || me.owner
            ? html`<fl-menu-item variant="destructive" onClick=${async () => {
                if (await flConfirm({ title: "Delete this message?", description: "Its replies stay.", confirmText: "Delete", destructive: true })) await act(() => it().delete());
              }}>Delete</fl-menu-item>`
            : null}
        </fl-menu>
      </div>
    </article>
  `;
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    flToast({ title: "Copied" });
  } catch {
    flToast({ title: text, description: "Copy it from here: this browser does not let the page." });
  }
}

function Editor({ record, done }) {
  const { board } = useBoard();
  const [text, setText] = useState(record.data.text);
  // The revision you started from: someone else's edit meanwhile is not overwritten.
  const [ifRevision] = useState(record.data.revision);
  const save = async (event) => {
    event?.preventDefault();
    if (await act(() => board.message(record.id).edit(text, { ifRevision }))) done();
  };
  return html`
    <form class="editor" onSubmit=${save}>
      <textarea class="fl-textarea" aria-label="Edit message" value=${text} onInput=${(e) => setText(e.target.value)}
        onKeyDown=${(e) => (e.key === "Escape" ? (e.stopPropagation(), done()) : e.key === "Enter" && !e.shiftKey && !e.isComposing && (e.preventDefault(), save()))} />
      <div class="row"><button class="fl-btn fl-btn-sm fl-btn-primary">Save</button><button type="button" class="fl-btn fl-btn-sm fl-btn-ghost" onClick=${done}>Cancel</button></div>
    </form>
  `;
}

/** "status=open area=ui" as labels. */
export function parseLabels(text) {
  return Object.fromEntries(
    text.split(/[\s,]+/).filter(Boolean).map((part) => {
      const at = part.indexOf("=");
      return at < 0 ? [part, ""] : [part.slice(0, at), part.slice(at + 1)];
    }),
  );
}

function LabelForm({ labels, save, done }) {
  const [text, setText] = useState(Object.entries(labels).map((entry) => entry.join("=")).join(" "));
  const submit = async (event) => {
    event.preventDefault();
    const next = parseLabels(text);
    const removed = Object.fromEntries(Object.keys(labels).filter((key) => !(key in next)).map((key) => [key, null]));
    if (await save({ ...removed, ...next })) done();
  };
  return html`
    <form class="row" onSubmit=${submit}>
      <input class="fl-input fl-input-sm" aria-label="Labels" placeholder="status=open area=ui" value=${text} onInput=${(e) => setText(e.target.value)} />
      <button class="fl-btn fl-btn-sm fl-btn-primary">Save</button>
      <button type="button" class="fl-btn fl-btn-sm fl-btn-ghost" onClick=${done}>Cancel</button>
    </form>
  `;
}

function Attachments({ files }) {
  if (!files.length) return null;
  return html`<div class="files">${files.map((file, i) =>
    file.mimeType?.startsWith("image/")
      ? html`<a href=${file.url} target="_blank" rel="noopener"><img src=${file.url} alt=${`Attachment ${i + 1}`} loading="lazy" /></a>`
      : html`<a class="chip" href=${file.url} target="_blank" rel="noopener" download>file ${i + 1} · ${Math.ceil((file.sizeBytes ?? 0) / 1024)} KB</a>`,
  )}</div>`;
}
