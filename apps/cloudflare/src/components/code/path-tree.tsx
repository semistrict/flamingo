import { useEffect, useRef, type CSSProperties } from "react";
import { useLatest } from "@flamingo/react/use-latest";
import type { FileTree as FileTreeModel, GitStatusEntry } from "@pierre/trees";
import { FileTree, useFileTree, useFileTreeSelector } from "@pierre/trees/react";

export interface PathTreeProps {
  /** What the tree is of, for screen readers. */
  label: string;
  /** Full paths of files; their directories follow from them. */
  paths: readonly string[];
  /** The file or directory that is open, if one is. */
  openPath?: string;
  /** How each file changed. */
  changes?: readonly GitStatusEntry[];
  expanded?: boolean;
  onOpenFile: (path: string) => void;
}

/** The tree in the Console's colors: drawn in a shadow root, as code is (see `CODE_STYLE`). */
const TREE_STYLE = {
  colorScheme: "inherit",
  "--trees-font-size-override": "12px",
  "--trees-padding-inline-override": "2px",
  "--trees-bg-override": "var(--card)",
  "--trees-fg-override": "var(--foreground)",
  "--trees-fg-muted-override": "var(--muted-foreground)",
  "--trees-accent-override": "var(--primary)",
  "--trees-border-color-override": "var(--border)",
  "--trees-search-bg-override": "var(--background)",
} as CSSProperties;

/** The search field and the space around it. */
const SEARCH_HEIGHT = 48;

/** Files by directory, with a search for their paths. As high as its rows, up to the height of the screen. */
export default function PathTree({ label, paths, openPath = "", changes, expanded, onOpenFile }: PathTreeProps) {
  const latest = useLatest({ openPath, onOpenFile });

  const { model } = useFileTree({
    paths,
    gitStatus: changes,
    search: true,
    density: "compact",
    stickyFolders: true,
    initialExpansion: expanded ? "open" : "closed",
    onSelectionChange: ([path]) => {
      if (path === undefined || path.endsWith("/") || path === latest.current.openPath) return;
      latest.current.onOpenFile(path);
      // With nothing kept open, choosing the same file again opens it again.
      if (!latest.current.openPath) model.restoreSelection([], null);
    },
  });

  const shownPaths = useRef(paths);
  useEffect(() => {
    if (shownPaths.current !== paths) {
      shownPaths.current = paths;
      model.resetPaths(paths, { initialExpandedPaths: model.getExpandedPaths() });
    }
    if (openPath) reveal(model, openPath);
  }, [model, paths, openPath]);

  const rows = useFileTreeSelector(model, (tree) => tree.getVisibleCount());
  const height = `min(calc(100vh - 6rem), ${rows * model.getItemHeight() + SEARCH_HEIGHT}px)`;
  return <FileTree model={model} aria-label={label} style={{ ...TREE_STYLE, height }} />;
}

/** Selects `path` in sight, in expanded directories. */
function reveal(model: FileTreeModel, path: string): void {
  const segments = path.split("/");
  for (let depth = 1; depth <= segments.length; depth++) {
    const directory = model.getItem(`${segments.slice(0, depth).join("/")}/`);
    if (directory?.isDirectory()) (directory as Extract<typeof directory, { expand(): void }>).expand();
  }
  const item = model.getItem(path) ?? model.getItem(`${path}/`);
  if (!item) return;
  model.restoreSelection([item.getPath()], item.getPath());
  model.scrollToPath(item.getPath(), { focus: false });
}
