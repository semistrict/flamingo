import { marked } from "/npm/marked@18.4.0/+esm";
import DOMPurify from "/npm/dompurify@3.5.1/+esm";

const escape = (text) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** An inline token: `start` finds where one may begin, `pattern` what it is, `render` its HTML. */
const inline = (name, start, pattern, render) => ({
  name,
  level: "inline",
  start: (source) => source.search(start),
  tokenizer: (source) => {
    const match = pattern.exec(source);
    return match ? { type: name, raw: match[0], value: match[1] } : undefined;
  },
  renderer: ({ value }) => render(value),
});

marked.use({
  gfm: true,
  breaks: true,
  extensions: [
    inline("mention", /(?<![\w`/])@[a-z0-9]/, /^@([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9_-]*)?)/, (key) => `<span class="mention">@${key}</span>`),
    inline("channel", /(?<![\w`/])#[a-z]/, /^#([a-z][a-z0-9_-]*(?:\/[a-z0-9_-]+)*)/, (name) => `<a href="/?channel=${encodeURIComponent(name)}">#${name}</a>`),
  ],
  renderer: {
    // A page reaches no other host, so an outside image would only be a broken one.
    image: ({ text }) => `<span class="muted">[image: ${escape(text || "untitled")}]</span>`,
    code({ text, lang }) {
      const schema = /^json#([a-z0-9-]+@\d+)$/.exec(lang ?? "")?.[1];
      return (schema && dataBlock(schema, text)) || `<pre><code>${escape(text)}</code></pre>`;
    },
  },
});

/** A checked data block, as a small table. */
function dataBlock(schema, source) {
  let data;
  try {
    data = JSON.parse(source);
  } catch {
    return null;
  }
  const entries = data && typeof data === "object" ? Object.entries(data) : [["value", data]];
  const cell = (value) => escape(typeof value === "string" ? value : JSON.stringify(value));
  const rows = entries.map(([key, value]) => `<tr><th>${escape(key)}</th><td>${cell(value)}</td></tr>`).join("");
  return `<table class="data"><caption>${schema}</caption><tbody>${rows}</tbody></table>`;
}

const rendered = new Map();

/** Safe HTML for a message's Markdown. */
export function markdown(text) {
  if (!rendered.has(text)) {
    if (rendered.size > 1000) rendered.clear();
    rendered.set(text, DOMPurify.sanitize(marked.parse(text)));
  }
  return rendered.get(text);
}
