import { browserOnly } from "@/components/browser-only";

/** Code and file trees. Their highlighter and its languages load only on pages that show some. */
export const CodeFile = browserOnly(import.meta.env.SSR ? null : () => import("./code-file"));
export const PathTree = browserOnly(import.meta.env.SSR ? null : () => import("./path-tree"));
