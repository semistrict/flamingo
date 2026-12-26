/**
 * Stored bindings by convention: each module in `bindings/` is one, with nothing to say of it in
 * `flamingo.jsonc`. Its name comes from the file, and its description from the comment on its class.
 */

/** Directory containing stored bindings' modules in a site repository. */
export const DEFAULT_BINDINGS_DIR = "bindings";

const MAX_DESCRIPTION = 2_000;

/** Path for binding `name`'s module: `ISSUE_QUEUE` → `bindings/issue-queue.ts`. */
export function bindingSourceFile(name: string): string {
  return `${DEFAULT_BINDINGS_DIR}/${name.toLowerCase().replaceAll("_", "-")}.ts`;
}

/** Whether a file in `bindings/`, by its name, is a binding: not a declaration, a test or a hidden file. */
export function isBindingFile(filename: string): boolean {
  return /^[^.].*\.[tj]s$/i.test(filename) && !/\.(d|test|spec)\.[tj]s$/i.test(filename);
}

/** `issue-queue.ts` → `ISSUE_QUEUE`. */
export function bindingNameOf(filename: string): string {
  return filename
    .replace(/\.[tj]s$/i, "")
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_");
}

/** What a module says of itself: the comment on its class, or else the one it starts with. */
export function bindingDescriptionOf(source: string, name: string): string {
  const text = commentOnClass(source) || commentAtStart(source);
  return text.slice(0, MAX_DESCRIPTION) || `Stored binding ${name}`;
}

function commentOnClass(source: string): string {
  const before = /^([^]*?)^export default (?:abstract )?class\b/m.exec(source)?.[1]?.trimEnd() ?? "";
  return before.endsWith("*/") ? plain(before.slice(before.lastIndexOf("/*"))) : "";
}

function commentAtStart(source: string): string {
  const start = source.trimStart();
  return plain(/^\/\*[^]*?\*\//.exec(start)?.[0] ?? /^(?:\/\/.*\n?)+/.exec(start)?.[0] ?? "");
}

/** The first paragraph of a comment, as one line. */
function plain(comment: string): string {
  const lines = comment
    .replace(/^\/\*+|\*+\/$/g, "")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:\/\/|\*)?\s?/, "").trim());
  const paragraph = lines.slice(lines.findIndex(Boolean));
  const end = paragraph.findIndex((line) => !line || line.startsWith("@"));
  return (end < 0 ? paragraph : paragraph.slice(0, end)).join(" ");
}
