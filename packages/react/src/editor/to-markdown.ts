import type { Node } from "@tiptap/pm/model";
import { defaultMarkdownSerializer, MarkdownSerializer } from "prosemirror-markdown";

const { nodes, marks } = defaultMarkdownSerializer;

/** A document as Markdown that `<Markdown>` shows as the same. Its nodes have the editor's names. */
export function toMarkdown(document: Node): string {
  return serializer.serialize(document, { tightLists: true }).trim();
}

const serializer = new MarkdownSerializer(
  {
    text: nodes.text!,
    paragraph: nodes.paragraph!,
    heading: nodes.heading!,
    blockquote: nodes.blockquote!,
    horizontalRule: nodes.horizontal_rule!,
    hardBreak(state, node, parent, index) {
      // A heading is one line.
      if (parent.type.name === "heading") state.write(" ");
      else nodes.hard_break!(state, node, parent, index);
    },
    image(state, { attrs: { src, alt, title } }) {
      state.write(`![${state.esc(alt ?? "")}](${src.replace(/\s/g, encodeURIComponent).replace(/[()]/g, "\\$&")}${title ? ` "${title.replaceAll('"', '\\"')}"` : ""})`);
    },
    codeBlock(state, node) {
      const { attrs, textContent } = node;
      const fence = "`".repeat(Math.max(3, ...[...textContent.matchAll(/`{3,}/g)].map(([ticks]) => ticks.length + 1)));
      state.write(`${fence}${attrs.language ?? ""}\n`);
      state.text(textContent, false);
      state.write("\n");
      state.write(fence);
      state.closeBlock(node);
    },
    bulletList: (state, node) => state.renderList(node, "  ", () => "- "),
    orderedList(state, node) {
      const first = node.attrs.start ?? 1;
      const width = String(first + node.childCount - 1).length;
      state.renderList(node, " ".repeat(width + 2), (index) => `${first + index}. `);
    },
    listItem: (state, node) => state.renderContent(node),
    taskList: (state, node) => state.renderList(node, "  ", (index) => `- [${node.child(index).attrs.checked ? "x" : " "}] `),
    taskItem: (state, node) => state.renderContent(node),
    table(state, node) {
      node.forEach((row, _offset, index) => {
        state.write(lineOf(row, cellText));
        state.ensureNewLine();
        if (index > 0) return;
        state.write(lineOf(row, alignment));
        state.ensureNewLine();
      });
      state.closeBlock(node);
    },
  },
  {
    bold: marks.strong!,
    italic: marks.em!,
    strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
    link: marks.link!,
    code: marks.code!,
  },
  // `<b` would begin an element, `&lt;` stand for another character, and `1)` begin a list.
  { escapeExtraCharacters: /<|&(?=#?\w+;)|(?<=^\s*\d+)\)/g },
);

function lineOf(row: Node, textOf: (cell: Node) => string): string {
  return `| ${row.children.map(textOf).join(" | ")} |`;
}

/** One line, as a cell must be. */
function cellText(cell: Node): string {
  return toMarkdown(cell)
    .replace(/\\\n|\n+/g, "<br>")
    .replaceAll("|", "\\|");
}

function alignment({ attrs: { align } }: Node): string {
  return { left: ":--", center: ":-:", right: "--:" }[align as string] ?? "---";
}
