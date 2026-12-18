import { evaluatePageExpression } from "./page-expression.ts";
import { createAriaTree, sanitizeUrl, truncate } from "./aria-tree.ts";

/**
 * Injected page runtime for Flamingo's Playwright-MCP-style preview browser tools.
 * Runs inside the previewed page frame (strictly inside the sandboxed iframe for hosted sites)
 * and provides:
 * - Playwright-style ARIA accessibility YAML snapshots with `[ref=eN]` element refs
 * - Stable element ref resolution across stateless Worker CDP reconnects
 * - Form/select/checkbox/slider/file-upload/drag helpers with native React/Preact event dispatch
 * - In-page console & uncaught error ring buffer so asynchronous logs between tool calls are never lost
 */

export const PREVIEW_RUNTIME_VERSION = 3;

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
  if (el.hasAttribute("disabled")) return true;
  if ("disabled" in el && Boolean((el as HTMLButtonElement).disabled)) return true;
  const fieldset = el.closest("fieldset:disabled");
  if (fieldset && !el.closest("fieldset:disabled > legend")) return true;
  return false;
}

function findFlSelectHost(el: Element): HTMLElement | null {
  if (el.tagName === "FL-SELECT") return el as HTMLElement;
  const root = el.getRootNode();
  if (root instanceof ShadowRoot && root.host.tagName === "FL-SELECT") {
    return root.host as HTMLElement;
  }
  return el.closest<HTMLElement>("fl-select");
}

function comboboxOptions(target: Element): Element[] {
  const root = target.getRootNode();
  const ids = ["aria-controls", "aria-owns"].flatMap((attr) => target.getAttribute(attr)?.match(/\S+/g) ?? []);
  const listbox = '[role="listbox"]';
  const options = '[role="option"], fl-option';
  if (ids.length) {
    const scope = root instanceof ShadowRoot || root instanceof Document ? root : null;
    return ids.flatMap((id) => {
      const box = scope?.getElementById(id) ?? target.shadowRoot?.getElementById(id);
      return box?.matches(listbox) ? Array.from(box.querySelectorAll(options)) : [];
    });
  }

  // Without an explicit relationship, only infer ownership within a single control.
  const local = target.shadowRoot ?? target;
  let boxes = local.querySelectorAll(listbox);
  if (!boxes.length && root instanceof ShadowRoot && root.querySelectorAll('[role="combobox"]').length === 1) {
    boxes = root.querySelectorAll(listbox);
  }
  return boxes.length === 1 ? Array.from(boxes[0]!.querySelectorAll(options)) : [];
}

function collapseOptionText(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function createRuntime(): FlamingoPreviewRuntime {
  const { snapshot, resolveRef } = createAriaTree();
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

    snapshot,
    resolveRef,

    refInfo(ref) {
      const target = resolveRef(ref);
      if (!target) return notFound(ref);
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rect = target.getBoundingClientRect();
      const flSelectHost = findFlSelectHost(target);
      const isSelect =
        target instanceof HTMLSelectElement || flSelectHost !== null || target.getAttribute("role") === "combobox";
      const isCheckboxOrRadio =
        (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")) ||
        target.tagName === "FL-SWITCH" ||
        target.tagName === "FL-CHECKBOX";
      const isFileInput = target instanceof HTMLInputElement && target.type === "file";
      const disabled = isDisabledElement(target) || (flSelectHost !== null && isDisabledElement(flSelectHost));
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
      if (target instanceof HTMLElement && (target.tagName === "FL-SWITCH" || target.tagName === "FL-CHECKBOX")) {
        const isCurrentlyChecked = Boolean((target as HTMLElement & { checked?: boolean }).checked);
        if (isCurrentlyChecked !== checked) target.click();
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

      // 1. First-party `<fl-select>` custom element (or its internal `[role="combobox"]` trigger)
      const flSelect = findFlSelectHost(target);
      if (flSelect) {
        if (isDisabledElement(flSelect) || isDisabledElement(target)) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Dropdown '${ref}' is disabled.`,
          };
        }
        if (values.length > 1) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Dropdown '${ref}' does not support multiple selection; pass a single value.`,
          };
        }
        const wanted = values[0];
        if (wanted === undefined) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Dropdown '${ref}' requires at least one value to select.`,
          };
        }
        const flOptions = Array.from(flSelect.querySelectorAll(":scope > fl-option"));
        const match = flOptions.find((opt) => {
          if (opt.hasAttribute("disabled")) return false;
          const label = collapseOptionText(opt);
          const optVal = opt.getAttribute("value") ?? label;
          return optVal === wanted || label === wanted;
        });
        if (!match) {
          return {
            ok: false,
            code: "ELEMENT_NOT_FOUND",
            message: `Option(s) not found or disabled in dropdown '${ref}': [${wanted}].`,
          };
        }
        const nextVal = match.getAttribute("value") ?? collapseOptionText(match);
        const selectApi = flSelect as HTMLElement & { value: string; hide?: (restoreFocus?: boolean) => void };
        selectApi.value = nextVal;
        selectApi.hide?.(false);
        flSelect.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        flSelect.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        return { ok: true };
      }

      // 2. Generic ARIA `[role="combobox"]`
      if (!(target instanceof HTMLSelectElement) && target.getAttribute("role") === "combobox") {
        if (isDisabledElement(target)) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Dropdown '${ref}' is disabled.`,
          };
        }
        if (values.length > 1) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Dropdown '${ref}' does not support multiple selection; pass a single value.`,
          };
        }
        const wanted = values[0];
        if (wanted === undefined) {
          return {
            ok: false,
            code: "INVALID_QUERY",
            message: `Dropdown '${ref}' requires at least one value to select.`,
          };
        }
        let comboOpts = comboboxOptions(target);
        if (comboOpts.length === 0 && target instanceof HTMLElement && target.getAttribute("aria-expanded") !== "true") {
          target.click();
          comboOpts = comboboxOptions(target);
        }
        const matched = comboOpts.find((opt) => {
          if (isDisabledElement(opt)) return false;
          const label = collapseOptionText(opt);
          const dataVal = opt.getAttribute("data-value") ?? opt.getAttribute("value");
          return dataVal === wanted || label === wanted;
        });
        if (!matched || !(matched instanceof HTMLElement)) {
          return {
            ok: false,
            code: "ELEMENT_NOT_FOUND",
            message: `Option(s) not found or disabled in dropdown '${ref}': [${wanted}].`,
          };
        }
        matched.click();
        return { ok: true };
      }

      // 3. Native `<select>`
      if (!(target instanceof HTMLSelectElement)) {
        return {
          ok: false,
          code: "INVALID_QUERY",
          message: `Element ref '${ref}' is <${target.tagName.toLowerCase()}>, not a <select>, <fl-select>, or combobox dropdown.`,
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
        const result = await evaluatePageExpression(fnSource, arg);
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
