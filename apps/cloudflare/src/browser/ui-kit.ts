/**
 * `/__flamingo/ui.js`: Flamingo Hosted-Page UI Kit (ES module).
 * Registers accessible Top Layer custom elements (`<fl-select>`, `<fl-menu>`, `<fl-dialog>`,
 * `<fl-popover>`, `<fl-tabs>`, `<fl-switch>`, `<fl-checkbox>`, `<fl-tooltip>`) and exposes
 * `flToast` + `flConfirm` both as ES exports and on `window`.
 */
import { flConfirm, FlDialogElement, registerDialogElements, type FlConfirmOptions } from "./ui-kit/dialog.ts";
import { FlMenuElement, FlMenuItemElement, FlSeparatorElement, registerMenuElements } from "./ui-kit/menu.ts";
import { FlPopoverElement, registerPopoverElements } from "./ui-kit/popover.ts";
import { FlOptionElement, FlSelectElement, registerSelectElements, type FlSelectOptionInfo } from "./ui-kit/select.ts";
import { FlTabElement, FlTabPanelElement, FlTabsElement, registerTabsElements } from "./ui-kit/tabs.ts";
import { flToast, type FlToastHandle, type FlToastOptions, type FlToastVariant } from "./ui-kit/toast.ts";
import { FlCheckboxElement, FlSwitchElement, registerToggleElements } from "./ui-kit/toggle.ts";
import { FlTooltipElement, registerTooltipElements } from "./ui-kit/tooltip.ts";

export {
  flConfirm,
  flToast,
  FlCheckboxElement,
  FlDialogElement,
  FlMenuElement,
  FlMenuItemElement,
  FlOptionElement,
  FlPopoverElement,
  FlSelectElement,
  FlSeparatorElement,
  FlSwitchElement,
  FlTabElement,
  FlTabPanelElement,
  FlTabsElement,
  FlTooltipElement,
};
export type { FlConfirmOptions, FlSelectOptionInfo, FlToastHandle, FlToastOptions, FlToastVariant };

export function registerFlamingoUiKit(): void {
  registerSelectElements();
  registerMenuElements();
  registerDialogElements();
  registerPopoverElements();
  registerTabsElements();
  registerToggleElements();
  registerTooltipElements();
}

declare global {
  interface Window {
    flConfirm?: typeof flConfirm;
    flToast?: typeof flToast;
  }
}

if (typeof window !== "undefined") {
  registerFlamingoUiKit();
  window.flConfirm = flConfirm;
  window.flToast = flToast;
}
