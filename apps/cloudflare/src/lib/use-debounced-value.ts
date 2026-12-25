import { useEffect, useState } from "react";

/** `value`, once it has stopped changing for a moment: what somebody typed, not each keystroke. */
export function useDebouncedValue<T extends string | number>(value: T, delayMs = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}
