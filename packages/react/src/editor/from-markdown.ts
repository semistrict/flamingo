import { DOMParser, type Node, type Schema } from "@tiptap/pm/model";
import { parseMarkdown } from "../rich/parse-markdown.ts";
import { taskBoxOf } from "../rich/tasks.ts";
import { SCHEMA } from "./extensions.ts";

/** Markdown as a document to edit, by the parser that `<Markdown>` shows it with. */
export function fromMarkdown(text: string, schema: Schema = SCHEMA): Node {
  return DOMParser.fromSchema(schema).parse(readable(parse(text)));
}

/** `- [ ]` with nothing after it is a task that someone is about to write. The parser has it as text. */
function parse(text: string): HTMLElement {
  const body = parseMarkdown(text, false);
  for (const item of body.querySelectorAll("li")) {
    const [, state] = /^\[([ x])\]$/i.exec(item.innerHTML.trim()) ?? [];
    if (state) item.innerHTML = `<input type="checkbox" disabled${state === " " ? "" : " checked"}>`;
  }
  return body;
}

/** Tasks and code as the editor's own elements have them. */
function readable(body: HTMLElement): HTMLElement {
  for (const list of body.querySelectorAll("ul")) {
    const boxes = [...list.children].map(taskBoxOf);
    if (!boxes.every((box) => box !== null)) continue;
    list.dataset.type = "taskList";
    for (const [index, item] of [...list.children].entries()) {
      Object.assign((item as HTMLElement).dataset, { type: "taskItem", checked: String(boxes[index]!.hasAttribute("checked")) });
      boxes[index]!.remove();
    }
  }
  for (const code of body.querySelectorAll("pre > code")) code.textContent = code.textContent!.replace(/\n$/, "");
  return body;
}

/** What Markdown gives without any HTML in it. The rest, such as `<details>`, the editor has no place for. */
const ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries("p h1 h2 h3 h4 h5 h6 strong em del pre ul li blockquote hr br table thead tbody tr".split(" ").map((tag) => [tag, []])),
  a: ["href", "title"],
  code: ["class"],
  img: ["src", "alt", "title"],
  input: ["type", "checked", "disabled"],
  ol: ["start"],
  td: ["align"],
  th: ["align"],
};

/** Whether nothing is lost when this is edited as rich text. */
export function canEdit(text: string): boolean {
  const body = parse(text);
  const isKnown = (element: Element) => ATTRIBUTES[element.localName] !== undefined && element.getAttributeNames().every((name) => ATTRIBUTES[element.localName]!.includes(name));
  if (![...body.querySelectorAll("*")].every(isKnown) || hasComments(body)) return false;
  const doc = fromMarkdown(text);
  // A list may mix tasks with other items, whose boxes would go; and an image may have come with all of its bytes.
  const isCounted = count(doc, "taskItem") === body.querySelectorAll("input").length && count(doc, "image") === body.querySelectorAll("img").length;
  return isCounted && letters(body.textContent!) === letters(doc.textContent);
}

function count(doc: Node, name: string): number {
  let found = 0;
  doc.descendants((node) => void (found += Number(node.type.name === name)));
  return found;
}

const letters = (text: string) => text.replace(/\s+/g, "");

/** `<!-- a note -->`. The parser's own are empty. */
function hasComments(body: HTMLElement): boolean {
  const comments = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_COMMENT);
  while (comments.nextNode()) if (comments.currentNode.nodeValue) return true;
  return false;
}
