/**
 * Fill in the field `selector` names, as someone typing would, for the page to notice. Runs in the
 * previewed page, so it uses nothing from around it.
 */
export function fillField(selector: string, value: string): void {
  const el = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
  if (!el) throw new Error(`Element not found for fill: ${selector}`);
  el.focus();
  // React puts a `value` of its own on the element, to tell what it wrote from what was typed: a
  // change made through that one is no news to it.
  const native = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
  if (native) native.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
