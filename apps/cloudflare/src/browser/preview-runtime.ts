/**
 * Injected page runtime for Flamingo's Playwright-MCP-style preview browser tools.
 * Runs inside the previewed page frame (strictly inside the sandboxed iframe for hosted sites)
 * and provides:
 * - Playwright-style ARIA accessibility YAML snapshots with `[ref=eN]` element refs
 * - Stable element ref resolution across stateless Worker CDP reconnects
 * - Form/select/checkbox/slider/file-upload/drag helpers with native React/Preact event dispatch
 * - In-page console & uncaught error ring buffer so asynchronous logs between tool calls are never lost
 */

export const PREVIEW_RUNTIME_VERSION = 2;

export interface PreviewRuntimeConsoleItem {
  seq: number;
  level: "error" | "warning" | "info" | "debug";
  type: string;
  text: string;
  timestamp: number;
}

export interface PreviewRuntimeSnapshotOutput {
  url: string;
  title: string;
  yaml: string;
  refCount: number;
}

export interface PreviewRuntimeRefInfo {
  ok: true;
  x: number;
  y: number;
  width: number;
  height: number;
  tagName: string;
  editable: boolean;
  isSelect: boolean;
  isCheckboxOrRadio: boolean;
  isFileInput: boolean;
  isDraggable: boolean;
  disabled: boolean;
}

export type PreviewRuntimeResult<T = { ok: true }> = T | { ok: false; code: string; message: string };

export interface FlamingoPreviewRuntime {
  version: number;
  snapshot(): PreviewRuntimeSnapshotOutput;
  resolveRef(ref: string): Element | null;
  refInfo(ref: string): PreviewRuntimeResult<PreviewRuntimeRefInfo>;
  fillElement(ref: string, value: string): PreviewRuntimeResult;
  setChecked(ref: string, checked: boolean): PreviewRuntimeResult;
  selectOption(ref: string, values: string[]): PreviewRuntimeResult;
  dragElements(startRef: string, endRef: string): PreviewRuntimeResult;
  uploadFiles(
    ref: string,
    files: Array<{ name: string; mimeType: string; contentBase64: string }>,
  ): PreviewRuntimeResult;
  hasText(needle: string): boolean;
  evaluateFn(fnSource: string, ref: string | null): Promise<PreviewRuntimeResult<{ ok: true; value: unknown; valueJson: string }>>;
  drainConsole(afterSeq: number): { entries: PreviewRuntimeConsoleItem[]; pageErrors: string[]; lastSeq: number };
}

declare global {
  interface Window {
    __flamingoPreview?: FlamingoPreviewRuntime;
  }
}

const MAX_BUFFERED_CONSOLE = 200;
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
const NON_FILLABLE_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "file",
  "button",
  "submit",
  "reset",
  "image",
  "hidden",
]);

function isDisabledElement(el: Element): boolean {
  if (el.getAttribute("aria-disabled") === "true") return true;
  if ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) return true;
  const fieldset = el.closest("fieldset:disabled");
  if (fieldset && !el.closest("fieldset:disabled > legend")) return true;
  return false;
}

function sanitizeUrl(raw: string): string {
  return raw.replace(SANDBOX_PREFIX_RE, "/sandbox/<redacted>");
}

function collapseWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function truncate(s: string, max = MAX_TEXT_CHARS): string {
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

function visibleTextOf(node: Node, depth = 0, includeHidden = false): string {
  if (depth > 20) return "";
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  if (includeHidden ? SKIP_TAGS.has(el.tagName) : isHiddenElement(el)) return "";
  if (el.tagName === "IMG") return el.getAttribute("alt") ?? "";
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel && ariaLabel.trim()) return ariaLabel;
  let out = "";
  const root: ParentNode = el.shadowRoot ?? el;
  for (const child of Array.from(root.childNodes)) {
    const part = visibleTextOf(child, depth + 1, includeHidden);
    if (part) out += (out ? " " : "") + part;
  }
  return out;
}

function getAccessibleName(el: Element, role: string): string {
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const rootNode = el.getRootNode();
    const lookup = rootNode instanceof ShadowRoot || rootNode instanceof Document ? rootNode : document;
    const parts: string[] = [];
    for (const id of labelledBy.trim().split(/\s+/)) {
      const refEl = lookup.getElementById(id);
      if (refEl) {
        const text = collapseWs(visibleTextOf(refEl, 0, true));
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
        .map((l) => collapseWs(visibleTextOf(l)))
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
      const text = collapseWs(visibleTextOf(legend));
      if (text) return truncate(text, 200);
    }
  }

  if (el.tagName === "FIGURE") {
    const caption = el.querySelector(":scope > figcaption");
    if (caption) {
      const text = collapseWs(visibleTextOf(caption));
      if (text) return truncate(text, 200);
    }
  }

  if (el.tagName === "TABLE") {
    const caption = el.querySelector(":scope > caption");
    if (caption) {
      const text = collapseWs(visibleTextOf(caption));
      if (text) return truncate(text, 200);
    }
  }

  if (NAME_FROM_CONTENT_ROLES.has(role)) {
    const text = collapseWs(visibleTextOf(el));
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

function createRuntime(): FlamingoPreviewRuntime {
  const refs = new Map<string, Element>();
  const elementToRef = new WeakMap<Element, string>();
  let nextRefId = 0;
  let consoleSeq = 0;
  const consoleBuffer: PreviewRuntimeConsoleItem[] = [];
  const pageErrorBuffer: Array<{ seq: number; message: string }> = [];

  const describeArg = (value: unknown): string => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack || String(value);
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };

  const pushConsole = (type: string, level: PreviewRuntimeConsoleItem["level"], text: string) => {
    consoleSeq += 1;
    consoleBuffer.push({
      seq: consoleSeq,
      level,
      type,
      text: sanitizeUrl(truncate(text, 1000)),
      timestamp: Date.now(),
    });
    if (consoleBuffer.length > MAX_BUFFERED_CONSOLE) {
      consoleBuffer.splice(0, consoleBuffer.length - MAX_BUFFERED_CONSOLE);
    }
  };

  const pushPageError = (message: string) => {
    consoleSeq += 1;
    const clean = sanitizeUrl(truncate(message, 1000));
    pageErrorBuffer.push({ seq: consoleSeq, message: clean });
    if (pageErrorBuffer.length > 100) {
      pageErrorBuffer.splice(0, pageErrorBuffer.length - 100);
    }
    consoleBuffer.push({
      seq: consoleSeq,
      level: "error",
      type: "pageerror",
      text: clean,
      timestamp: Date.now(),
    });
    if (consoleBuffer.length > MAX_BUFFERED_CONSOLE) {
      consoleBuffer.splice(0, consoleBuffer.length - MAX_BUFFERED_CONSOLE);
    }
  };

  const consoleMethods: Array<[keyof Console, PreviewRuntimeConsoleItem["level"]]> = [
    ["debug", "debug"],
    ["log", "info"],
    ["info", "info"],
    ["warn", "warning"],
    ["error", "error"],
  ];
  for (const [method, level] of consoleMethods) {
    const orig = console[method] as ((...args: unknown[]) => unknown) | undefined;
    if (typeof orig === "function") {
      (console as unknown as Record<string, (...args: unknown[]) => unknown>)[method] = function (
        ...args: unknown[]
      ) {
        try {
          pushConsole(method === "warn" ? "warning" : String(method), level, args.map(describeArg).join(" "));
        } catch {
          // ignore
        }
        return orig.apply(console, args);
      };
    }
  }

  window.addEventListener("error", (event: ErrorEvent) => {
    const err = event.error;
    const msg = err instanceof Error ? err.message : event.message || "Uncaught error";
    pushPageError(msg);
  });
  window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    const msg = reason instanceof Error ? reason.message : describeArg(reason);
    pushPageError(`Unhandled rejection: ${msg}`);
  });

  const resolveRef = (ref: string): Element | null => {
    const el = refs.get(ref);
    if (!el || !el.isConnected) return null;
    return el;
  };

  const notFound = (ref: string): { ok: false; code: string; message: string } => ({
    ok: false,
    code: "ELEMENT_NOT_FOUND",
    message: `Element ref '${ref}' was not found or is detached from the DOM. Call browser_snapshot to get fresh element refs.`,
  });

  const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, val: string): void => {
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, val);
    else el.value = val;
  };

  return {
    version: PREVIEW_RUNTIME_VERSION,

    snapshot() {
      for (const [id, el] of refs) {
        if (!el.isConnected) refs.delete(id);
      }
      let snapshotRefCount = 0;
      let nodeCounter = 0;

      const assignRef = (el: Element): string => {
        snapshotRefCount += 1;
        const existing = elementToRef.get(el);
        if (existing && refs.get(existing) === el) {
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
        if (nodeCounter >= MAX_SNAPSHOT_NODES || isHiddenElement(el)) return [];

        const role = getRole(el);
        const childRoot: ParentNode = el.shadowRoot ?? el;

        if (role === "presentation" || role === "none") {
          return buildChildren(childRoot, false);
        }

        const name = getAccessibleName(el, role);
        const pointer = hasPointerCursor(el);
        const isInteractive = INTERACTIVE_ROLES.has(role) || pointer || (el instanceof HTMLElement && el.isContentEditable);

        // Collapse non-interactive unnamed generic containers so the snapshot stays concise.
        if (role === "generic" && !name && !isInteractive && !el.hasAttribute("data-testid")) {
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

        if (el instanceof HTMLAnchorElement && el.hasAttribute("href")) {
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

    refInfo(ref) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rect = target.getBoundingClientRect();
      const isSelect = target instanceof HTMLSelectElement;
      const isCheckboxOrRadio =
        target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio");
      const isFileInput = target instanceof HTMLInputElement && target.type === "file";
      const disabled = isDisabledElement(target);
      const inputType = target instanceof HTMLInputElement ? (target.type || "text").toLowerCase() : "";
      const editable =
        !disabled &&
        ((target instanceof HTMLInputElement && !NON_FILLABLE_INPUT_TYPES.has(inputType) && !target.readOnly) ||
          (target instanceof HTMLTextAreaElement && !target.readOnly) ||
          (target instanceof HTMLElement && target.isContentEditable));
      const isDraggable =
        (target instanceof HTMLElement && target.draggable) || target.getAttribute("draggable") === "true";
      return {
        ok: true,
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
        width: rect.width,
        height: rect.height,
        tagName: target.tagName.toLowerCase(),
        editable,
        isSelect,
        isCheckboxOrRadio,
        isFileInput,
        isDraggable,
        disabled,
      };
    },

    fillElement(ref, value) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      if (isDisabledElement(target)) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `Element ref '${ref}' is disabled and cannot be edited.`,
        };
      }
      if (target instanceof HTMLInputElement) {
        const inputType = (target.type || "text").toLowerCase();
        if (NON_FILLABLE_INPUT_TYPES.has(inputType)) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Element ref '${ref}' (<input type="${inputType}">) is not an editable text or range field.`,
          };
        }
        if (target.readOnly) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Element ref '${ref}' is read-only and cannot be edited.`,
          };
        }
      }
      if (target instanceof HTMLTextAreaElement && target.readOnly) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `Element ref '${ref}' is read-only and cannot be edited.`,
        };
      }
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (target instanceof HTMLElement) target.focus({ preventScroll: true });

      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        setNativeValue(target, value);
        target.dispatchEvent(new InputEvent("input", { bubbles: true, data: value }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true };
      }
      if (target instanceof HTMLElement && target.isContentEditable) {
        target.textContent = value;
        target.dispatchEvent(new InputEvent("input", { bubbles: true, data: value }));
        return { ok: true };
      }
      return {
        ok: false,
        code: "INVALID_QUERY",
        message: `Element ref '${ref}' (<${target.tagName.toLowerCase()}>) is not an editable text field.`,
      };
    },

    setChecked(ref, checked) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      if (isDisabledElement(target)) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `Element ref '${ref}' is disabled and cannot be toggled.`,
        };
      }
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      if (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")) {
        if (target.type === "radio" && !checked) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Radio input ref '${ref}' cannot be unchecked directly; select another radio in the group.`,
          };
        }
        if (target.checked !== checked) {
          target.click();
          if (target.checked !== checked) {
            return {
              ok: false,
              code: "INVALID_QUERY",
              message: `Element ref '${ref}' prevented state change to checked=${String(checked)}.`,
            };
          }
        }
        return { ok: true };
      }
      if (target instanceof HTMLElement && (target.getAttribute("role") === "checkbox" || target.getAttribute("role") === "switch" || target.getAttribute("role") === "radio")) {
        const isCurrentlyChecked = target.getAttribute("aria-checked") === "true";
        if (isCurrentlyChecked !== checked) target.click();
        return { ok: true };
      }
      return {
        ok: false,
        code: "INVALID_QUERY",
        message: `Element ref '${ref}' (<${target.tagName.toLowerCase()}>) is not a checkbox, radio, or switch.`,
      };
    },

    selectOption(ref, values) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      if (!(target instanceof HTMLSelectElement)) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `Element ref '${ref}' is <${target.tagName.toLowerCase()}>, not a <select> dropdown.`,
        };
      }
      if (isDisabledElement(target)) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `Dropdown '${ref}' is disabled.`,
        };
      }
      if (!target.multiple && values.length > 1) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `Dropdown '${ref}' does not support multiple selection; pass a single value.`,
        };
      }
      const options = Array.from(target.options);
      const matchedOptions = new Set<HTMLOptionElement>();
      let firstMatchedValue: string | null = null;
      const missing: string[] = [];
      for (const wanted of values) {
        const match = options.find(
          (opt) =>
            !opt.disabled && (opt.value === wanted || opt.text.trim() === wanted || opt.label.trim() === wanted),
        );
        if (!match) {
          missing.push(wanted);
        } else {
          matchedOptions.add(match);
          if (firstMatchedValue === null) firstMatchedValue = match.value;
        }
      }
      if (missing.length > 0) {
        return {
          ok: false,
          code: "ELEMENT_NOT_FOUND",
          message: `Option(s) not found or disabled in dropdown '${ref}': [${missing.join(", ")}].`,
        };
      }
      for (const opt of options) {
        opt.selected = matchedOptions.has(opt);
      }
      if (!target.multiple && firstMatchedValue !== null) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (setter) setter.call(target, firstMatchedValue);
        else target.value = firstMatchedValue;
      }
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    },

    dragElements(startRef, endRef) {
      const start = resolveRef(startRef);
      if (!start) return notFound(startRef);
      const end = resolveRef(endRef);
      if (!end) return notFound(endRef);

      start.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const dataTransfer = new DataTransfer();
      start.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer }));
      end.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      end.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer }));
      end.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }));
      end.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
      start.dispatchEvent(new DragEvent("dragend", { bubbles: true, cancelable: true, dataTransfer }));
      return { ok: true };
    },

    uploadFiles(ref, files) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      if (!(target instanceof HTMLInputElement) || target.type !== "file") {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `Element ref '${ref}' is not a file input (<input type="file">).`,
        };
      }
      if (isDisabledElement(target)) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `File input ref '${ref}' is disabled.`,
        };
      }
      if (files.length > 1 && !target.multiple) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `File input ref '${ref}' does not allow multiple files.`,
        };
      }
      const dt = new DataTransfer();
      for (const f of files) {
        const bin = atob(f.contentBase64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new File([bytes], f.name, { type: f.mimeType }));
      }
      target.files = dt.files;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    },

    hasText(needle) {
      const bodyText = document.body?.innerText ?? "";
      return bodyText.includes(needle);
    },

    async evaluateFn(fnSource, ref) {
      let arg: Element | undefined;
      if (ref) {
        const target = resolveRef(ref);
        if (!target) return notFound(ref);
        arg = target;
      }
      try {
        // Runs inside the headless Chromium opaque-origin sandbox frame (never in the Worker).
        const fn = (0, eval)(`(${fnSource})`) as unknown;
        const result =
          typeof fn === "function"
            ? await (ref ? fn(arg) : fn())
            : await fn;
        let valueJson: string;
        if (result === undefined) {
          valueJson = "undefined";
        } else {
          try {
            valueJson = JSON.stringify(result, null, 2) ?? "undefined";
          } catch {
            valueJson = String(result);
          }
        }
        let safeValue: unknown = result;
        try {
          safeValue = result === undefined ? null : JSON.parse(JSON.stringify(result));
        } catch {
          safeValue = String(result);
        }
        return { ok: true, value: safeValue, valueJson };
      } catch (err) {
        return {
          ok: false,
          code: "EVAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },

    drainConsole(afterSeq) {
      const entries = consoleBuffer.filter((e) => e.seq > afterSeq);
      const pageErrors = pageErrorBuffer.filter((e) => e.seq > afterSeq).map((e) => e.message);
      return { entries, pageErrors, lastSeq: consoleSeq };
    },
  };
}

if (typeof window !== "undefined" && window.__flamingoPreview?.version !== PREVIEW_RUNTIME_VERSION) {
  window.__flamingoPreview = createRuntime();
}
