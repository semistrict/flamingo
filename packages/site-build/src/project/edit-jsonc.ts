import { applyEdits, createScanner, findNodeAtLocation, parseTree, type Edit, type Node } from "jsonc-parser";

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

/**
 * Set the value at `path` in a JSONC file, leaving its comments and layout alone. Objects on the way
 * there are made if they are missing. A new property comes last in its object, after a comment that
 * the one before it has on its line.
 */
export function setJsoncValue(text: string, path: readonly string[], value: Json): string {
  const root = parseTree(text, [], { allowTrailingComma: true });
  if (root?.type !== "object") throw new SyntaxError("Expected a JSONC file that holds an object.");

  const existing = findNodeAtLocation(root, [...path]);
  if (existing) {
    const layout = layoutAt(text, existing.offset);
    return applyEdits(text, [{ offset: existing.offset, length: existing.length, content: print(value, layout) }]);
  }
  const key = path.at(-1)!;
  const parentPath = path.slice(0, -1);
  const parent = findNodeAtLocation(root, parentPath);
  if (!parent) return setJsoncValue(text, parentPath, { [key]: value });
  if (parent.type !== "object") throw new SyntaxError(`Expected '${parentPath.join(".")}' to be an object.`);
  return applyEdits(text, insertLast(text, parent, key, value));
}

interface Layout {
  indent: string;
  unit: string;
  eol: string;
}

function insertLast(text: string, parent: Node, key: string, value: Json): Edit[] {
  const last = parent.children?.at(-1);
  if (!last) {
    const { indent, unit, eol } = layoutAt(text, parent.offset);
    const inner = { indent: indent + unit, unit, eol };
    const content = `${eol}${inner.indent}${property(key, value, inner)}${eol}${indent}`;
    return [{ offset: parent.offset + 1, length: 0, content }];
  }

  const end = last.offset + last.length;
  const isOneLine = !text.slice(parent.offset, last.offset).includes("\n");
  if (isOneLine) return [{ offset: end, length: 0, content: `, ${property(key, value)}` }];

  const layout = layoutAt(text, last.offset);
  const comma = trailingComma(text, end);
  const afterValue = comma === null ? end : comma + 1;
  const comment = /^[ \t]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*?\*\/)/.exec(text.slice(afterValue))?.[0] ?? "";
  const line = `${layout.eol}${layout.indent}${property(key, value, layout)}`;
  return [
    ...(comma === null ? [{ offset: end, length: 0, content: "," }] : []),
    { offset: afterValue + comment.length, length: 0, content: comma === null ? line : `${line},` },
  ];
}

/** Where the comma after an object's last property is, if it has one. */
function trailingComma(text: string, from: number): number | null {
  const scanner = createScanner(text, true);
  scanner.setPosition(from);
  scanner.scan();
  const offset = scanner.getTokenOffset();
  return text[offset] === "," ? offset : null;
}

function layoutAt(text: string, offset: number): Layout {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart, offset))![0];
  return { indent, unit: indent.includes("\t") ? "\t" : "  ", eol: text.includes("\r\n") ? "\r\n" : "\n" };
}

/** Without a layout, on one line. */
function property(key: string, value: Json, layout?: Layout): string {
  return `${JSON.stringify(key)}: ${print(value, layout)}`;
}

function print(value: Json, layout?: Layout): string {
  const lines = JSON.stringify(value, null, layout?.unit ?? 1).split("\n");
  return layout ? lines.join(`${layout.eol}${layout.indent}`) : lines.map((line) => line.trim()).join(" ");
}
