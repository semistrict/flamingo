import { setConsoleFunction } from "three";

/** What React Three Fiber does, and nobody who writes a site can change. */
const NOT_THEIRS = "THREE.Clock: This module has been deprecated";

/** Has three say in the console what concerns the site, whose logs people and agents read. */
export function quietConsole(): void {
  setConsoleFunction((type: "log" | "warn" | "error", message: string, ...details: unknown[]) => {
    if (!message.startsWith(NOT_THEIRS)) console[type](message, ...details);
  });
}
