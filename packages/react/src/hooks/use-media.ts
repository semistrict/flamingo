import { useCallback, useSyncExternalStore } from "react";

/** Whether a media query holds now, such as `(max-width: 640px)`. Renders again when that changes. */
export function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => {
      const media = matchMedia(query);
      media.addEventListener("change", listener);
      return () => media.removeEventListener("change", listener);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => matchMedia(query).matches);
}

/** As wide as a phone: what opens above the page comes from its bottom edge (`ui-kit/sheet.css` has the same width). */
export const PHONE = "(max-width: 640px)";

/** Used with a finger: a field that has the focus brings up a keyboard, over half of the page. */
export const TOUCH = "(pointer: coarse)";
