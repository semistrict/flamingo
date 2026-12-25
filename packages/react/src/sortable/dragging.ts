import type { Customizable, Plugins } from "@dnd-kit/abstract";
import { Accessibility, KeyboardSensor, PointerActivationConstraints, PointerSensor } from "@dnd-kit/dom";

const isElement = (target: EventTarget | null): target is Element => target instanceof Element;

/**
 * By the pointer, an item can be dragged wherever it is touched, and by keyboard with its handle. A
 * finger on the handle drags at once, and elsewhere after a moment, as it may be scrolling the page.
 */
export const SENSORS = [
  PointerSensor.configure({
    activatorElements: ({ element }) => [element],
    activationConstraints({ pointerType, target }, { handle }) {
      if (isElement(target) && handle?.contains(target)) return undefined;
      return pointerType === "touch" ? [new PointerActivationConstraints.Delay({ value: 250, tolerance: 5 })] : [new PointerActivationConstraints.Distance({ value: 5 })];
    },
    // Buttons and links in an item do as they should when clicked, and can be dragged.
    preventActivation: ({ target }) => isElement(target) && target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=slider]") !== null,
  }),
  KeyboardSensor,
];

/** `Sorting` itself says where an item is: these would read out IDs. */
const silent = Accessibility.configure({
  announcements: { dragstart: () => undefined, dragend: () => undefined },
  screenReaderInstructions: { draggable: "Press the space bar to pick it up, the arrow keys to move it, the space bar again to drop it, or Escape to leave it where it was." },
});

export const PLUGINS: Customizable<Plugins> = (defaults) => [...defaults.filter((plugin) => plugin !== Accessibility), silent];
