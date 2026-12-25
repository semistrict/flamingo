import { win32 } from "node:path";

/** Derive a fallback site name from a POSIX or Windows project directory path. */
export function deriveProjectSiteName(targetDir: string): string {
  const trimmed = targetDir.replace(/[\\/]+$/, "");
  const name = win32.basename(trimmed);
  if (!name || /^[a-zA-Z]:$/.test(name)) return "flamingo-app";
  return name;
}
