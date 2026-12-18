import type { ThemeAppearance } from "@flamingo/protocol";
import { MODAL_BASE_STYLES } from "./styles-base.ts";
import { MODAL_CONTROLS_STYLES } from "./styles-controls.ts";

export const MODAL_STYLES = `${MODAL_BASE_STYLES}${MODAL_CONTROLS_STYLES}`;

export function applyAppearanceAttr(host: HTMLElement, appearance: ThemeAppearance): void {
  if (appearance === "dark" || appearance === "light") {
    host.setAttribute("data-flamingo-appearance", appearance);
  } else {
    host.removeAttribute("data-flamingo-appearance");
  }
}
