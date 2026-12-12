/** Shared ARIA tree and document-local references. No browser automation or global hooks. */
const MAX_TEXT_CHARS = 500;
const MAX_SNAPSHOT_NODES = 2500;
const SANDBOX_PREFIX_RE = /\/sandbox(?:-ext)?\/[^/?#]+/g;

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE"]);
const NAME_FROM_CONTENT_ROLES = new Set([
  "button",
  "link",
  "heading",
  "option",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "checkbox",
  "radio",
  "switch",
  "cell",
  "columnheader",
  "rowheader",
  "treeitem",
  "tooltip",
]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "switch",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "slider",
  "spinbutton",
  "option",
]);
const SECTIONING_ANCESTORS = new Set(["ARTICLE", "ASIDE", "MAIN", "NAV", "SECTION"]);
export function sanitizeUrl(raw: string): string {
  return raw.replace(SANDBOX_PREFIX_RE, "/sandbox/<redacted>");
}

function collapseWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function truncate(s: string, max = MAX_TEXT_CHARS): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function yamlQuote(s: string): string {
  return JSON.stringify(s);
}

function yamlTextValue(s: string): string {
  if (/^[:\-#?&*!|>'"%@`,[\]{}]/.test(s) || /[:#]\s/.test(s) || s.includes("\n")) {
    return yamlQuote(s);
  }
  return s;
}

function isHiddenElement(el: Element): boolean {
  if (SKIP_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute("hidden")) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el instanceof HTMLInputElement && el.type === "hidden") return true;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return true;
  return false;
}

function hasSectioningAncestor(el: Element): boolean {
  let cur = el.parentElement;
  while (cur && cur !== document.body) {
    if (SECTIONING_ANCESTORS.has(cur.tagName)) return true;
    cur = cur.parentElement;
  }
  return false;
}

function getExplicitRole(el: Element): string | null {
  const raw = el.getAttribute("role");
  if (!raw) return null;
  const token = raw.trim().split(/\s+/)[0]?.toLowerCase();
  return token || null;
}

function getImplicitRole(el: Element): string | null {
  const tag = el.tagName;
  switch (tag) {
    case "A":
    case "AREA":
      return el.hasAttribute("href") ? "link" : null;
    case "BUTTON":
      return "button";
    case "SUMMARY":
      return "button";
    case "TEXTAREA":
      return "textbox";
    case "SELECT": {
      const sel = el as HTMLSelectElement;
      return sel.multiple || sel.size > 1 ? "listbox" : "combobox";
    }
    case "OPTION":
      return "option";
    case "OPTGROUP":
      return "group";
    case "INPUT": {
      const type = ((el as HTMLInputElement).type || "text").toLowerCase();
      switch (type) {
        case "button":
        case "submit":
        case "reset":
        case "image":
        case "file":
          return "button";
        case "checkbox":
          return "checkbox";
        case "radio":
          return "radio";
        case "range":
          return "slider";
        case "number":
          return "spinbutton";
        case "search":
          return "searchbox";
        case "hidden":
          return null;
        default:
          return "textbox";
      }
    }
    case "H1":
    case "H2":
    case "H3":
    case "H4":
    case "H5":
    case "H6":
      return "heading";
    case "NAV":
      return "navigation";
    case "MAIN":
      return "main";
    case "HEADER":
      return hasSectioningAncestor(el) ? "generic" : "banner";
    case "FOOTER":
      return hasSectioningAncestor(el) ? "generic" : "contentinfo";
    case "ASIDE":
      return "complementary";
    case "ARTICLE":
      return "article";
    case "SECTION":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "generic";
    case "FORM":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "form" : "generic";
    case "UL":
    case "OL":
    case "MENU":
      return "list";
    case "LI":
      return "listitem";
    case "TABLE":
      return "table";
    case "THEAD":
    case "TBODY":
    case "TFOOT":
      return "rowgroup";
    case "TR":
      return "row";
    case "TH":
      return el.getAttribute("scope") === "row" ? "rowheader" : "columnheader";
    case "TD":
      return "cell";
    case "IMG": {
      const alt = el.getAttribute("alt");
      if (alt === "" && !el.hasAttribute("aria-label") && !el.hasAttribute("aria-labelledby")) return "presentation";
      return "img";
    }
    case "SVG":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "img" : "presentation";
    case "DIALOG":
      return "dialog";
    case "DETAILS":
      return "group";
    case "FIELDSET":
      return "group";
    case "FIGURE":
      return "figure";
    case "BLOCKQUOTE":
      return "blockquote";
    case "PROGRESS":
      return "progressbar";
    case "METER":
      return "meter";
    case "HR":
      return "separator";
    case "P":
      return "paragraph";
    case "CODE":
      return "code";
    case "IFRAME":
      return "iframe";
    case "OUTPUT":
      return "status";
    default:
      return "generic";
  }
}

function getRole(el: Element): string {
  const explicit = getExplicitRole(el);
  if (explicit) return explicit;
  return getImplicitRole(el) ?? "generic";
}

function getHeadingLevel(el: Element): number | null {
  const ariaLevel = el.getAttribute("aria-level");
  if (ariaLevel) {
    const n = Number.parseInt(ariaLevel, 10);
    if (Number.isFinite(n) && n >= 1) return n;
  }
  const m = /^H([1-6])$/.exec(el.tagName);
  return m ? Number.parseInt(m[1]!, 10) : null;
}

function visibleTextOf(node: Node, omit: (el: Element) => boolean, depth = 0, includeHidden = false): string {
  if (depth > 20) return "";
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  if (omit(el)) return "";
  if (includeHidden ? SKIP_TAGS.has(el.tagName) : isHiddenElement(el)) return "";
  if (el.tagName === "IMG") return el.getAttribute("alt") ?? "";
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel && ariaLabel.trim()) return ariaLabel;
  let out = "";
  const root: ParentNode = el.shadowRoot ?? el;
  for (const child of Array.from(root.childNodes)) {
    const part = visibleTextOf(child, omit, depth + 1, includeHidden);
    if (part) out += (out ? " " : "") + part;
  }
  return out;
}

function getAccessibleName(el: Element, role: string, omit: (el: Element) => boolean): string {
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const rootNode = el.getRootNode();
    const lookup = rootNode instanceof ShadowRoot || rootNode instanceof Document ? rootNode : document;
    const parts: string[] = [];
    for (const id of labelledBy.trim().split(/\s+/)) {
      const refEl = lookup.getElementById(id);
      if (refEl) {
        const text = collapseWs(visibleTextOf(refEl, omit, 0, true));
        if (text) parts.push(text);
      }
    }
    if (parts.length > 0) return truncate(parts.join(" "), 200);
  }

  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel && ariaLabel.trim()) return truncate(collapseWs(ariaLabel), 200);

  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    el instanceof HTMLMeterElement ||
    el instanceof HTMLProgressElement
  ) {
    if ("labels" in el && el.labels && el.labels.length > 0) {
      const labelText = Array.from(el.labels)
        .map((l) => collapseWs(visibleTextOf(l, omit)))
        .filter(Boolean)
        .join(" ");
      if (labelText) return truncate(labelText, 200);
    }
    if (el instanceof HTMLInputElement) {
      const t = (el.type || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset") {
        if (el.value) return truncate(collapseWs(el.value), 200);
      }
      if (t === "image") {
        const alt = el.getAttribute("alt");
        if (alt) return truncate(collapseWs(alt), 200);
      }
    }
    const placeholder = el.getAttribute("placeholder");
    if (placeholder && placeholder.trim()) return truncate(collapseWs(placeholder), 200);
  }

  if (el.tagName === "IMG") {
    const alt = el.getAttribute("alt");
    if (alt && alt.trim()) return truncate(collapseWs(alt), 200);
  }

  if (el.tagName === "FIELDSET") {
    const legend = el.querySelector(":scope > legend");
    if (legend) {
      const text = collapseWs(visibleTextOf(legend, omit));
      if (text) return truncate(text, 200);
    }
  }

  if (el.tagName === "FIGURE") {
    const caption = el.querySelector(":scope > figcaption");
    if (caption) {
      const text = collapseWs(visibleTextOf(caption, omit));
      if (text) return truncate(text, 200);
    }
  }

  if (el.tagName === "TABLE") {
    const caption = el.querySelector(":scope > caption");
    if (caption) {
      const text = collapseWs(visibleTextOf(caption, omit));
      if (text) return truncate(text, 200);
    }
  }

  if (NAME_FROM_CONTENT_ROLES.has(role)) {
    const text = collapseWs(visibleTextOf(el, omit));
    if (text) return truncate(text, 200);
  }

  const title = el.getAttribute("title");
  if (title && title.trim()) return truncate(collapseWs(title), 200);

  return "";
}

interface SnapshotTreeNode {
  kind: "element" | "text" | "prop";
  role?: string;
  name?: string;
  attrs?: string[];
  ref?: string;
  value?: string;
  text?: string;
  propName?: string;
  propValue?: string;
  children?: SnapshotTreeNode[];
}

function hasPointerCursor(el: Element): boolean {
  const style = window.getComputedStyle(el);
  if (style.cursor !== "pointer") return false;
  // Avoid marking every child of a pointer-cursor container unless the element itself is clickable.
  const parent = el.parentElement;
  if (parent && window.getComputedStyle(parent).cursor === "pointer") {
    return false;
  }
  return true;
}

export function createAriaTree(options: { omit?: (el: Element) => boolean; shared?: boolean } = {}) {
  const { omit = () => false, shared = false } = options;
  const refs = new Map<string, Element>();
  const elementToRef = new WeakMap<Element, string>();
  let nextRefId = 0;
  const resolveRef = (ref: string): Element | null => {
    const el = refs.get(ref);
    if (!el || !el.isConnected) return null;
    return el;
  };

  return {
    snapshot() {
      // Shared tabs expose only the most recent tree. The preview browser also resolves older connected refs.
      if (shared) refs.clear();
      else {
        for (const [id, el] of refs) {
          if (!el.isConnected) refs.delete(id);
        }
      }
      let snapshotRefCount = 0;
      let nodeCounter = 0;

      const assignRef = (el: Element): string => {
        snapshotRefCount += 1;
        const existing = elementToRef.get(el);
        if (existing && (shared || refs.get(existing) === el)) {
          refs.set(existing, el);
          return existing;
        }
        nextRefId += 1;
        const id = `e${nextRefId}`;
        elementToRef.set(el, id);
        refs.set(id, el);
        return id;
      };

      const buildChildren = (parent: ParentNode, suppressText: boolean): SnapshotTreeNode[] => {
        const out: SnapshotTreeNode[] = [];
        for (const child of Array.from(parent.childNodes)) {
          if (nodeCounter >= MAX_SNAPSHOT_NODES) break;
          if (child.nodeType === Node.TEXT_NODE) {
            if (suppressText) continue;
            const text = collapseWs(child.textContent ?? "");
            if (text) {
              nodeCounter += 1;
              out.push({ kind: "text", text: truncate(text) });
            }
          } else if (child.nodeType === Node.ELEMENT_NODE) {
            const built = buildElement(child as Element);
            for (const item of built) out.push(item);
          }
        }
        return out;
      };

      const buildElement = (el: Element): SnapshotTreeNode[] => {
        if (nodeCounter >= MAX_SNAPSHOT_NODES || omit(el) || isHiddenElement(el)) return [];

        const role = getRole(el);
        const childRoot: ParentNode = el.shadowRoot ?? el;

        if (role === "presentation" || role === "none") {
          return buildChildren(childRoot, false);
        }

        const name = getAccessibleName(el, role, omit);
        const pointer = hasPointerCursor(el);
        const isInteractive = INTERACTIVE_ROLES.has(role) || pointer || (el instanceof HTMLElement && el.isContentEditable);

        // Collapse non-interactive unnamed generic containers so the snapshot stays concise.
        const textTarget = shared && Array.from(el.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
        if (role === "generic" && !textTarget && !name && !isInteractive && !el.hasAttribute("data-testid")) {
          return buildChildren(childRoot, false);
        }

        nodeCounter += 1;
        const attrs: string[] = [];

        if (role === "heading") {
          const level = getHeadingLevel(el);
          if (level !== null) attrs.push(`[level=${level}]`);
        }

        if (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio")) {
          if (el.indeterminate) attrs.push("[checked=mixed]");
          else if (el.checked) attrs.push("[checked]");
        } else {
          const ariaChecked = el.getAttribute("aria-checked");
          if (ariaChecked === "true") attrs.push("[checked]");
          else if (ariaChecked === "mixed") attrs.push("[checked=mixed]");
        }

        if (
          ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) ||
          el.getAttribute("aria-disabled") === "true"
        ) {
          attrs.push("[disabled]");
        }

        const ariaExpanded = el.getAttribute("aria-expanded");
        if (ariaExpanded === "true") attrs.push("[expanded]");
        else if (el.tagName === "DETAILS" && (el as HTMLDetailsElement).open) attrs.push("[expanded]");

        if (
          (el instanceof HTMLOptionElement && el.selected) ||
          el.getAttribute("aria-selected") === "true"
        ) {
          attrs.push("[selected]");
        }

        const ariaPressed = el.getAttribute("aria-pressed");
        if (ariaPressed === "true") attrs.push("[pressed]");
        else if (ariaPressed === "mixed") attrs.push("[pressed=mixed]");

        if (document.activeElement === el) {
          attrs.push("[active]");
        }

        const ref = assignRef(el);
        attrs.push(`[ref=${ref}]`);
        if (pointer && !INTERACTIVE_ROLES.has(role)) {
          attrs.push("[cursor=pointer]");
        }

        const props: SnapshotTreeNode[] = [];
        let value: string | undefined;

        if (el instanceof HTMLInputElement) {
          const t = (el.type || "text").toLowerCase();
          if (t === "password") {
            if (el.value) value = "***";
          } else if (t !== "checkbox" && t !== "radio" && t !== "button" && t !== "submit" && t !== "reset" && t !== "image") {
            if (el.value) value = truncate(el.value, 200);
            if (!el.value && el.placeholder && el.placeholder !== name) {
              props.push({ kind: "prop", propName: "/placeholder", propValue: truncate(el.placeholder, 120) });
            }
          }
        } else if (el instanceof HTMLTextAreaElement) {
          if (el.value) value = truncate(el.value, 200);
          if (!el.value && el.placeholder && el.placeholder !== name) {
            props.push({ kind: "prop", propName: "/placeholder", propValue: truncate(el.placeholder, 120) });
          }
        } else if (el instanceof HTMLElement && el.isContentEditable) {
          const txt = collapseWs(el.textContent ?? "");
          if (txt && txt !== name) value = truncate(txt, 200);
        }

        if (!shared && el instanceof HTMLAnchorElement && el.hasAttribute("href")) {
          const href = el.getAttribute("href") ?? "";
          if (href) {
            props.push({ kind: "prop", propName: "/url", propValue: sanitizeUrl(href) });
          }
        }

        // For roles whose name already comes from text content, don't duplicate plain text children.
        const suppressDirectText = NAME_FROM_CONTENT_ROLES.has(role) && Boolean(name) && role !== "option";
        const children =
          el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
            ? props
            : [...props, ...buildChildren(childRoot, suppressDirectText)];

        // Deduplicate single text child that repeats the accessible name.
        const filteredChildren =
          children.length === 1 && children[0]?.kind === "text" && children[0].text === name
            ? []
            : children;

        return [
          {
            kind: "element",
            role,
            name: name || undefined,
            attrs,
            ref,
            value,
            children: filteredChildren,
          },
        ];
      };

      const renderNodes = (nodes: SnapshotTreeNode[], indent: number): string[] => {
        const pad = "  ".repeat(indent);
        const lines: string[] = [];
        for (const node of nodes) {
          if (node.kind === "text" && node.text) {
            lines.push(`${pad}- text: ${yamlTextValue(node.text)}`);
          } else if (node.kind === "prop" && node.propName && node.propValue !== undefined) {
            lines.push(`${pad}- ${node.propName}: ${yamlTextValue(node.propValue)}`);
          } else if (node.kind === "element" && node.role) {
            const parts = [node.role];
            if (node.name) parts.push(yamlQuote(node.name));
            if (node.attrs && node.attrs.length > 0) parts.push(...node.attrs);
            const head = `${pad}- ${parts.join(" ")}`;
            const kids = node.children ?? [];
            if (node.value !== undefined && kids.length === 0) {
              lines.push(`${head}: ${yamlQuote(node.value)}`);
            } else if (kids.length === 0) {
              lines.push(head);
            } else {
              lines.push(`${head}:`);
              if (node.value !== undefined) {
                lines.push(`${"  ".repeat(indent + 1)}- /value: ${yamlQuote(node.value)}`);
              }
              lines.push(...renderNodes(kids, indent + 1));
            }
          }
        }
        return lines;
      };

      const body = document.body;
      const rootNodes = body ? buildChildren(body, false) : [];
      const yaml = rootNodes.length > 0 ? renderNodes(rootNodes, 0).join("\n") : "- document: (empty)";

      return {
        url: sanitizeUrl(window.location.href),
        title: typeof document.title === "string" ? document.title : "",
        yaml,
        refCount: snapshotRefCount,
      };
    },

    resolveRef,
    clear() { refs.clear(); },
  };
}
