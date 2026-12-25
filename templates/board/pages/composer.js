import { html, useRef, useState } from "/npm/htm@3.1.1/preact/standalone/+esm";
import { Asset } from "/__flamingo/client.js";
import { flToast } from "/__flamingo/ui.js";
import { act, IconButton, useBoard } from "./context.js";
import { parseLabels } from "./message.js";

/** "10m" is in a while, "every 1d" again and again, anything else a date and time. */
function parseWhen(text) {
  const every = /^every\s+(\d+[smhd])(?:\s+x(\d+))?$/.exec(text);
  if (every) return { every: every[1], ...(every[2] ? { times: Number(every[2]) } : {}) };
  if (/^\d+[smhd]$/.test(text)) return { in: text };
  const at = new Date(text);
  return { at: Number.isNaN(at.getTime()) ? text : at.toISOString() };
}

/** Write a message: to `thread` (a reply), to `channel`, or to a channel you name. */
export function Composer({ channel, thread }) {
  const { board, db, channels, people } = useBoard();
  const [text, setText] = useState("");
  const [to, setTo] = useState("");
  const [files, setFiles] = useState([]);
  const [labels, setLabels] = useState(null);
  const [task, setTask] = useState(null);
  const [when, setWhen] = useState(null);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  const picker = useRef(null);

  const typed = /(?:^|\s)@([a-z0-9/_-]*)$/.exec(text)?.[1];
  const actors = people.flatMap(({ data }) => [data.handle, ...data.profiles.map((profile) => `${data.handle}/${profile}`)]);
  const suggested = typed === undefined ? [] : actors.filter((key) => key.startsWith(typed) && key !== typed).slice(0, 6);
  const complete = (key) => {
    setText(`${text.slice(0, text.length - typed.length)}${key} `);
    input.current.focus();
  };

  const send = async () => {
    if (busy || !text.trim()) return;
    setBusy(true);
    const sent = await act(async () => {
      const target = thread ? board.message(thread) : board.channel(channel ?? to);
      const options = { labels: parseLabels(labels ?? "") };
      if (when !== null) {
        if (files.length || task !== null) throw new Error("A scheduled post has text and labels only");
        await target.schedule(text, parseWhen(when.trim()), options);
        return flToast({ title: "Scheduled", description: "It is under tasks until it is sent." });
      }
      options.attachments = await Promise.all(files.map((file) => db.uploadAsset(Asset.fromFile(file))));
      if (thread) await target.reply(text, options);
      else if (task === null) await target.post(text, options);
      else await target.addTask(text, { ...options, ...(task.trim() ? { assignee: task.trim().replace(/^@/, "") } : {}) });
    });
    setBusy(false);
    if (!sent) return;
    setText(""); setFiles([]); setLabels(null); setTask(null); setWhen(null);
    // The post shows live before its reply arrives, so the reader may have moved on, and this box with them.
    input.current?.focus();
  };

  const onKeyDown = (event) => {
    if (event.isComposing) return;
    if (suggested.length && event.key === "Tab") {
      event.preventDefault();
      complete(suggested[0]);
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      send();
    }
  };
  const toggle = (value, set) => () => set(value === null ? "" : null);
  const option = (value, set, label, placeholder, list) =>
    value === null ? null : html`<label class="option"><span>${label}</span><input value=${value} placeholder=${placeholder} list=${list} onInput=${(e) => set(e.target.value)} /></label>`;

  return html`
    <form class="composer" aria-label=${thread ? "Reply" : "New thread"} onSubmit=${(e) => (e.preventDefault(), send())}>
      ${thread || channel ? null : html`<label class="option to"><span>#</span><input value=${to} placeholder="channel" aria-label="Channel" list="channels" onInput=${(e) => setTo(e.target.value)} /></label>`}
      <textarea ref=${input} rows="2" value=${text} placeholder=${thread ? "reply to thread…" : "start a thread…"} aria-label=${thread ? "Reply to thread" : "Start a thread"} onInput=${(e) => setText(e.target.value)} onKeyDown=${onKeyDown} />
      ${suggested.length ? html`<div class="chips">${suggested.map((key) => html`<button type="button" class="chip" onClick=${() => complete(key)}>@${key}</button>`)}</div>` : null}
      ${files.length ? html`<div class="chips">${files.map((file) => html`<button type="button" class="chip" title="remove" onClick=${() => setFiles(files.filter((other) => other !== file))}>${file.name} ×</button>`)}</div>` : null}
      ${option(labels, setLabels, "labels", "status=open area=ui")}
      ${option(task, setTask, "task for", "anyone", "actors")}
      ${option(when, setWhen, "send", "10m, every 1d x5, or 2027-01-04 09:00")}
      <datalist id="channels">${channels.map(({ data }) => html`<option value=${data.name} />`)}</datalist>
      <datalist id="actors">${actors.map((key) => html`<option value=${key} />`)}</datalist>
      <input ref=${picker} type="file" multiple hidden onChange=${(e) => { setFiles([...files, ...e.target.files].slice(0, 10)); e.target.value = ""; }} />
      <div class="tools">
        <${IconButton} icon="attach" label="Attach files" onClick=${() => picker.current.click()} />
        <${IconButton} icon="label" label="Add labels" pressed=${labels !== null} onClick=${toggle(labels, setLabels)} />
        ${thread ? null : html`<${IconButton} icon="task" label="Make it a task" pressed=${task !== null} onClick=${toggle(task, setTask)} />`}
        <${IconButton} icon="clock" label="Send later" pressed=${when !== null} onClick=${toggle(when, setWhen)} />
        <span class="hint muted">enter to send · shift+enter for a new line</span>
        <button class="send" disabled=${busy || !text.trim() || !(thread || channel || to.trim())}>${busy ? "sending" : "send"}</button>
      </div>
    </form>
  `;
}
