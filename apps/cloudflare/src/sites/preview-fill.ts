/**
 * What `site_preview` runs in the previewed page to fill in a field, so each of these uses nothing
 * from around it.
 */

/**
 * Puts the focus in a field and selects what it holds, for `value` to be typed over it. True when it
 * can be typed; other fields, such as one for a date, have it when this returns.
 */
export function startFilling(el: Element, value: string): boolean {
  (el as HTMLElement).focus();
  if ((el as HTMLElement).isContentEditable) {
    getSelection()!.selectAllChildren(el);
    return true;
  }
  const typed = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && /^(?:text|search|email|url|tel|password|number)$/.test(el.type));
  if (typed && value !== "") {
    el.select();
    return true;
  }
  // React puts a `value` of its own on the element, to tell what it wrote from what was typed: a
  // change made through that one is no news to it.
  const native = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
  if (!native) throw new Error(`Only a field can be filled, and this is <${el.localName}>`);
  native.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return false;
}

/** What a page hears when someone is done with a field. */
export function finishFilling(el: Element): void {
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
