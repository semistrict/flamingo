import { getSchema, Node, type AnyExtension } from "@tiptap/core";
import { Code } from "@tiptap/extension-code";
import { HardBreak } from "@tiptap/extension-hard-break";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { StarterKit } from "@tiptap/starter-kit";
import { safeImage } from "../rich/safe-address.ts";

/** An image, which the page can show if it is the site's own. `<Markdown>` makes a link of any other. */
const Image = Node.create({
  name: "image",
  group: "inline",
  inline: true,
  draggable: true,
  addAttributes: () => ({ src: {}, alt: {}, title: {} }),
  // Copied from another program, one may come with all of its bytes, which are no address to store.
  parseHTML: () => [{ tag: 'img[src]:not([src^="data:"])' }],
  renderHTML: ({ node: { attrs } }) => (safeImage(attrs.src) ? ["img", attrs] : ["span", { class: "fl-editor-image" }, attrs.alt || attrs.src]),
});

/** What text can have in it: all that Markdown can say, and nothing else. */
export const EXTENSIONS: readonly AnyExtension[] = [
  StarterKit.configure({
    // Markdown has no underline.
    underline: false,
    link: { openOnClick: false, defaultProtocol: "https", HTMLAttributes: { rel: null, target: null } },
    code: false,
    hardBreak: false,
  }),
  // Code can be in a link, or bold.
  Code.extend({ excludes: "" }),
  // ⌘Enter is left to the page, which sends the form with it.
  HardBreak.extend({ addKeyboardShortcuts: () => ({ "Shift-Enter": ({ editor }) => editor.commands.setHardBreak() }) }),
  TaskList,
  TaskItem.configure({ nested: true, a11y: { checkboxLabel: (node) => node.firstChild?.textContent || "Task" } }),
  TableKit,
  Image,
];

export const SCHEMA = getSchema([...EXTENSIONS]);
