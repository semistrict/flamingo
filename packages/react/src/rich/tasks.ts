/** `- [x] this`, as the parser writes it: an item that begins with a box, in a paragraph where the list's items are apart. */
export function taskBoxOf({ firstElementChild: first }: Element): Element | null {
  const box = first?.localName === "p" ? first.firstElementChild : first;
  return isTaskBox(box) ? box : null;
}

export const isTaskBox = (node: Element | null | undefined): node is Element => node?.localName === "input" && node.getAttribute("type") === "checkbox";
